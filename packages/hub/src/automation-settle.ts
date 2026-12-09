// docketship#2255 (reqts/hub-automation.md, story 3): the hub runs the settle class while it holds `automation:owner:settle`.
// The rules are the bridge's own: `due()` (settle-on-done, settle-superseded, settle-blocked), `cancelledSettles` (settle-cancelled) and the closed-subject sweep (settle-closed, `closed-sweep.ts`) fed with the hub's world (`hubWorld`) and the rows of the subjects its row feed names, and the archive predicate `quietEnoughToArchive`.
// Effects go through the agent link: `settle` (which applies the archive rule for the rule that settled the thread, with `parked` and `launched`) and `stop-wakes` (delete a thread's scheduled tasks, unwatch its PRs).
// A thread the owner started by hand in T3 has no launch record, so `launchedByDocketship` is false for it and neither the settle command nor the reconcile archives it.
// `settle-undelivered` is not here: the bridge creates it in the wake send's failure path and resumes it from its outbox, so it runs with the message class (packages/core/src/automation-owner.ts).
import { due } from '../../../src/core/automation.ts'
import { formatVerifyValue, verifyArmedSubject, verifyArmingDue, type VerifyNotRunWhy, type VerifyState } from '../../../src/core/verify-gate.ts'
import { RunLimitError, withRunLimit } from '../../core/src/run-limit.ts'
import { cancelledSettles } from '../../../src/core/cancelled-settles.ts'
import type { AutomationAction, AutomationRecord, LaunchRecord, SubjectKey, ThreadFacts } from '../../../src/core/model.ts'
import { ARCHIVE_SETTLE_RULES, lastActivityAt, quietEnoughToArchive, threadQuietToArchive, type QuietThreads } from '../../../src/core/quiet-archive.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { markSettledStoryReady, writeExternalWaitMarker } from './automation/perform.ts'
import { subjectOf } from '../../../src/core/work.ts'
import { setCancelledStoryReady } from '../../../src/producer/picker/issue-marker-write.ts'
import { effectRefOf, type EffectClaims } from '../../../src/state/effect-claims.ts'
import { automationClassOf } from '../../core/src/automation-owner.ts'
import { LEASE_LOST, backoffUntil, isPinRefusal, resendDelivery, startDelivery, type DeliveryDeps, type RecordBase, type SendHooks } from './automation-delivery.ts'
import { scopedDueInput } from './automation-scope.ts'
import { hubWorld, type HubWorld, type AutomationSources, type HubRead } from './automation-world.ts'
import type { RowFeed } from './row-feed.ts'
import { launchedThreadIds } from './launch-lists.ts'
import { createSettleLedger, type SettleReads } from './settle-ledger.ts'
import { createClosedSweep, type ClosedSweepReads } from './closed-sweep.ts'
import type { StopWakesPr, ThreadVerb } from './agent-link.ts'
import type { AutomationWriter } from './row-thread-verbs.ts'

/** A pass reconciles at most this many archives, as the bridge's `ARCHIVES_PER_PASS`. */
const ARCHIVES_PER_PASS = 25
/** A thread still unarchived this long after the hub's archive ask is asked again, across a hub restart too. */
const ARCHIVE_RETRY_MS = 5 * 60_000
const SETTLE_DELAY_MS = 5_000
/** The reconcile asks an agent to archive a thread at most this many times per settle; a thread the agent keeps declining to archive is then left listed. */
const MAX_ARCHIVE_ASKS = 3
/** The commandId prefix of the records this runner writes, so it finds its own pending records after a restart and a bridge's records stay the bridge's. */
const HUB_ID = 'hub:'
/** The feed consumer name of this runner: its own pending set, so the runners of one hub each see every changed subject. */
const FEED_CONSUMER = 'settle'

type VerifyAction = Extract<AutomationAction, { rule: 'verify-gate' }>
type FeedbackAction = Extract<AutomationAction, { rule: 'verify-feedback' }>
type SettleAction = Extract<AutomationAction, { rule: 'settle-on-done' | 'settle-superseded' | 'settle-closed' | 'settle-blocked' | 'settle-cancelled' | 'verify-feedback' }>
const isSettleAction = (action: AutomationAction): action is SettleAction =>
  (action.rule === 'settle-on-done' || action.rule === 'settle-superseded' || action.rule === 'settle-closed' || action.rule === 'settle-blocked' || action.rule === 'settle-cancelled' || action.rule === 'verify-feedback') && automationClassOf(action.rule) === 'settle'
const isVerifyAction = (action: AutomationAction): action is VerifyAction => action.rule === 'verify-gate' && automationClassOf(action.rule) === 'settle'

/** docketship#4089: how long past the command's own timeout a run may stay `running` before the gate reads it as timed out. It covers the agent's reply and the record write. */
const VERIFY_DEADLINE_MARGIN_MS = 60_000

/** What the hub's verify sender answers: the agent's report, or why the command did not run. */
export type VerifyOutcome =
  | { kind: 'ran'; report: { sha: string; code: number | null; timedOut: boolean; tail: string; cutLines: number; sameHead?: boolean | undefined } }
  | { kind: 'not-run'; why: Exclude<VerifyNotRunWhy, 'timeout'> }

/** The bridge's `cancelledStory` dep on the hub's `gh`: returns the story to ready, and leaves a retired or closed story alone. */
export const cancelledStoryWith = (gh: Pick<GitHubPort, 'run'>) => async (subject: string, actor: string): Promise<void> => {
  const match = /^story:([^/]+\/[^#]+)#(\d+)$/.exec(subject)
  if (match?.[1] === undefined || match[2] === undefined) throw new Error(`cannot return ${subject} to ready: no single story`)
  await setCancelledStoryReady(match[1], Number(match[2]), actor, gh)
}

export interface SettleRunnerOptions {
  /** docketship#2337: the journal's hook for each delivery attempt and drop (`journal-writers.ts`). Absent: none is written. */
  journal?: DeliveryDeps['journal']
  /** docketship#2648: the settle rules read the rows of the subjects `rowFeed` names (docketship `reqts/hub-event-derive.md`, rule 5) and no other row; the runner derives none. */
  sources: AutomationSources & { rowFeed: RowFeed }
  /** Called with the subjects each evaluation read (the changed ones, the ones this runner still owes work on, and the subjects that share a thread with them). Tests count them. */
  onEvaluate?: (subjects: ReadonlySet<SubjectKey>) => void
  /** True while the store still names this hub as the settle class's owner (`HubOwnerLeases.holds('settle')`). Called before every effect. */
  holds: () => Promise<boolean>
  threads: {
    command(threadId: string, verb: ThreadVerb, text?: string, modelSelection?: undefined, candidates?: undefined, pr?: StopWakesPr, rule?: string): Promise<{ notes?: string[] | undefined; archived?: boolean | undefined }>
  }
  /** The shared `automation` set, where the settle record goes. */
  automation: AutomationWriter
  /** docketship#4089: runs a repo's verify command on the agent that holds the thread's worktree (`AgentLink.verifyOn`). Absent: a verify gate records `not-run` (agent offline). */
  verify?: (run: { threadId: string; repo: string; branch: string; cmd: string; timeoutMs: number; previousSha: string | null }) => Promise<VerifyOutcome>
  /** Whether the agent holding the thread names `stop-wakes` in its hello's `commandKinds` (`AgentLink.serves`); a command to an agent that does not would be refused. Absent: sent. */
  serves?: (threadId: string, kind: 'stop-wakes') => Promise<boolean>
  /** The shared effect claims (`RowWrites.effects`): the bridge's `effect:<subject>:settle:...` claim, taken before each send, so a bridge and the hub never both run one settle. Absent: no claim. */
  claims?: Pick<EffectClaims, 'claim' | 'confirm'> & Partial<Pick<EffectClaims, 'retryReleases'>>
  /** Returns a cancelled story to ready before its thread settles (the bridge's `cancelledStory`). Absent: a `settle-cancelled` for a story fails, as the bridge's does. */
  cancelledStory?: (subject: string, actor: string) => Promise<void>
  /** docketship#2736 follow-up: the hub's `gh`, for the story markers a settle leaves behind. `settle-blocked` writes the bridge's durable blocked marker first (a failed write leaves the thread open); `settle-on-done` and `settle-superseded` move an `active` marker to `ready` after the settle. Absent: no marker is written. */
  markers?: Pick<GitHubPort, 'run'>
  /** Whether the thread's story is parked for a decision (the hub's mirror); undefined when it cannot tell, and an unknown state never archives. */
  parked?: (threadId: string) => Promise<boolean | undefined>
  /** docketship#5286: the reads of the closed-subject sweep (`closed-sweep.ts`). Absent: no `settle-closed` is due. */
  closedSweep?: ClosedSweepReads
  /** docketship#4072: called after a settle command was sent for a thread (not a verify-feedback message), with the thread's id. The curator reads that thread's digest and PR facts. Never awaited: a model call does not hold the pass, and a throw is a warning. Absent: none. */
  onSettled?: (threadId: string) => Promise<unknown> | void
  /** Runs after a pass's writes so the merged ledger holds them before the next pass reads it (`HubLedger.settle`). */
  afterWrite?: () => Promise<void>
  newId: () => string
  now: () => Date
  warn?: (message: string) => void
}

export interface SettlePass {
  /** The rules the pass settled a thread for, in order. */
  settled: Array<{ rule: string; threadId: string }>
  /** The threads the archive reconcile asked an agent to archive. */
  archived: string[]
  /** The cleanup notes `stop-wakes` returned, per thread. */
  cleanup: Array<{ threadId: string; notes: string[] }>
}

export function createSettleRunner(options: SettleRunnerOptions) {
  const warn = options.warn ?? (() => undefined)
  const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
  const newId = (): string => `${HUB_ID}${options.newId()}`
  /** The records this runner wrote, newest state, laid over the merged ledger: the ledger refreshes on its own poll and may not hold them yet. */
  const own = new Map<string, AutomationRecord>()
  const settleLedger = createSettleLedger(own)
  const sweep = options.closedSweep === undefined ? null : createClosedSweep(options.closedSweep, warn)
  let running = false
  let closed = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastVersion: string | null = null
  /** When the earliest pending record's backoff ends; the timer runs a pass then even if the sources hold still. */
  let retryAt: number | null = null
  /** Subjects with a settle action due at the last pass: the next pass reads them again until a record (or a changed row) takes the action off. */
  let carry = new Set<SubjectKey>()
  /** The subjects this pass evaluates: the feed's changed subjects and `carry`. Set at the start of a pass. */
  let working: ReadonlySet<SubjectKey> = new Set()
  // docketship#4926: what the archive reconcile reads of a thread is kept per thread object (the hub keeps one object per unchanged thread), and what it reads of the launch lists per list,
  // so a pass over an unchanged world reads no message and no launch record.
  const activity = new WeakMap<ThreadFacts, number>()
  const quietThreads: QuietThreads = new WeakMap()
  const activityOf = (thread: ThreadFacts): number => {
    const held = activity.get(thread)
    if (held !== undefined) return held
    const at = lastActivityAt(thread)
    activity.set(thread, at)
    return at
  }
  /** A value read from a list, kept while the hub hands over the same list at the same length (a ledger merge builds new lists; `settle-ledger.ts` keys its reads the same way). */
  const perList = <T>(read: (list: readonly LaunchRecord[]) => T) => {
    const held = new WeakMap<readonly LaunchRecord[], { length: number; value: T }>()
    return (list: readonly LaunchRecord[]): T => {
      const found = held.get(list)
      if (found !== undefined && found.length === list.length) return found.value
      const value = read(list)
      held.set(list, { length: list.length, value })
      return value
    }
  }
  /** docketship#4855: the subjects of promote launches. */
  const promotingIn = perList((list) => list.filter((l) => l.kind === 'promote').map((l) => l.subjectKey))

  const put = async (id: string, record: AutomationRecord): Promise<void> => {
    await options.automation.record(id, record)
    own.set(id, record)
    settleLedger.changed()
  }
  const mark = async (id: string, status: 'sent' | 'dropped', record?: AutomationRecord): Promise<void> => {
    await options.automation.mark(id, status, record)
    const base = own.get(id) ?? record
    if (base === undefined) return
    own.set(id, { ...base, status })
    settleLedger.changed()
  }

  /** The hub's newest world with this runner's own records laid over its ledger; `without` leaves one record out, so a pending record does not hide the action it stands for. */
  async function viewOf(without?: string, read: HubRead = 'shared'): Promise<HubWorld> {
    const world = await hubWorld(options.sources, options.now(), read)
    return { ...world, ledger: { ...world.ledger, automation: settleLedger.merged(world.ledger.automation, without) } }
  }

  /** The settle actions due on the hub's newest inputs for `subjects`; `without` leaves one record out, so a pending record does not hide the action it stands for. */
  async function current(subjects: ReadonlySet<SubjectKey>, without?: string, read: HubRead = 'shared'): Promise<{ actions: Array<SettleAction | VerifyAction>; d: HubWorld; subjects: ReadonlySet<SubjectKey> }> {
    const view = await viewOf(without, read)
    const scope = scopedDueInput(view, subjects, options.sources.rowFeed.rowOf)
    options.onEvaluate?.(scope.subjects)
    const reads = settleLedger.reads(view.ledger.automation)
    // docketship#4728: this class merges no PR, so the merge lane skips every PR row; its pause and spent-merge lookups would each walk the whole ledger.
    const mergeSkip = new Set(scope.rows.filter((row) => row.kind === 'pr').map((row) => row.key))
    // docketship#4089: the policy carries each repo's `verify`; the settle rules read it, the other rules this runner ignores do not.
    const found = due({ ...scope.input, policy: view.policy, automationIndex: reads.byThread, mergeSkip }).filter((a): a is SettleAction | VerifyAction => isSettleAction(a) || isVerifyAction(a))
    // The hub reads no remote environments, so no thread is foreign to it.
    const cancelled = cancelledSettles({ rows: scope.rows, ledger: { ...view.ledger, automation: reads.cancels }, t3: view.t3, foreign: () => false })
    return { actions: [...found, ...cancelled], d: view, subjects: scope.subjects }
  }
  const sameAction = (a: SettleAction | VerifyAction, b: SettleAction | VerifyAction): boolean => {
    if (a.rule !== b.rule || a.threadId !== b.threadId) return false
    if (a.rule === 'settle-cancelled' && b.rule === 'settle-cancelled') return a.ordinal === b.ordinal
    if (a.rule === 'verify-gate' && b.rule === 'verify-gate') return a.claim === b.claim && a.attempt === b.attempt && a.expire === b.expire
    if (a.rule === 'verify-feedback' && b.rule === 'verify-feedback') return a.claim === b.claim
    return true
  }
  /** As the bridge's `stillDue`: the action is due on a fresh derive. */
  const stillDue = async (action: SettleAction | VerifyAction, without?: string): Promise<boolean> => {
    // The rows come from the feed, so bring them current before the last check; the world below is read as of the same moment.
    await options.sources.rowFeed.settle()
    if (action.rule === 'settle-closed') return sweep !== null && (await sweep.due(await viewOf(without, 'exact'), options.sources.rowFeed.rowOf, action.threadId)).actions.length > 0
    return (await current(new Set([action.subject]), without, 'exact')).actions.some((a) => sameAction(a, action))
  }

  /** The bridge's record for each rule (packages/hub/src/automation/perform.ts): `settle-cancelled` is keyed by its subject, the others by nothing. The payload (`{action, claim}`) is what a bridge resends from after a handover. */
  const baseOf = (action: SettleAction): RecordBase => ({ threadId: action.threadId, rule: action.rule, key: action.rule === 'settle-cancelled' ? action.subject : action.rule === 'verify-feedback' ? action.claim : null, value: null })
  const effectOf = (action: SettleAction) => effectRefOf(action.subject, action.rule === 'verify-feedback' ? 'wake' : 'settle', baseOf(action))

  /** A write that marks the record sent failed: the send is out, so it reads as a failed delivery (the record stays `pending`, the cleanup does not run) and the retry timer arms. */
  class MarkFailed extends Error {}
  const delivery: DeliveryDeps = {
    claims: options.claims,
    journal: options.journal,
    holds: options.holds,
    now: options.now,
    put,
    mark: async (id, status, record) => {
      try {
        await mark(id, status, record)
      } catch (error) {
        if (status === 'sent') throw new MarkFailed(message(error))
        throw error
      }
    },
    warn,
  }
  const armRetry = (at: number): void => {
    retryAt = retryAt === null ? at : Math.min(retryAt, at)
  }

  /**
   * The send behind a record, as the bridge's `deliver`: a cancelled story goes back to ready first, then the thread settles, then (whatever the lease does meanwhile) the
   * cleanup runs, because the settle is out and the next owner would not know to do it.
   */
  const sendOf = (action: SettleAction, out: SettlePass): SendHooks<{ archived?: boolean | undefined }> => (action.rule === 'verify-feedback' ? feedbackHooks(action) : settleHooks(action, out))

  /** docketship#4089: the first failed verify run's output goes to the thread as one message. A failed send leaves the record `pending` and is resent, as a settle's is. */
  const feedbackHooks = (action: FeedbackAction): SendHooks<{ archived?: boolean | undefined }> => ({
    send: () => options.threads.command(action.threadId, 'message', action.text, undefined, undefined, undefined, action.rule),
    refusal: (error) => (isPinRefusal(error) ? `hub settle: ${action.rule} for ${action.threadId} dropped: the agent refused it (${message(error)})` : null),
    onFailure: (error) => warn(`hub settle: ${action.rule} for ${action.threadId} failed: ${message(error)}`),
  })

  const settleHooks = (action: Exclude<SettleAction, FeedbackAction>, out: SettlePass): SendHooks<{ archived?: boolean | undefined }> => ({
    async send() {
      if ((action.rule as string) === 'settle-blocked' && options.markers !== undefined) {
        if (!(await options.holds())) return LEASE_LOST
        const view = await viewOf()
        const io = { gh: options.markers, now: options.now, warn }
        if (!(await writeExternalWaitMarker(io, options.sources.rowFeed.rowOf(action.subject), action, view.github.issues.find((i) => i.key === action.subject)))) throw new Error(`the wait marker for ${action.subject} was not written`)
        if (!(await options.holds())) return LEASE_LOST
      }
      if (action.rule === 'settle-cancelled' && action.subject.startsWith('story:')) {
        if (options.cancelledStory === undefined) throw new Error('cannot return a cancelled story to ready')
        // T3's external cancellation facts have no canceller; only a docketship Stop supplies one.
        await options.cancelledStory(action.subject, action.actor ?? 'unknown')
        if (!(await options.holds())) return LEASE_LOST
      }
      return options.threads.command(action.threadId, 'settle', undefined, undefined, undefined, undefined, action.rule)
    },
    refusal: (error) => (isPinRefusal(error) ? `hub settle: ${action.rule} for ${action.threadId} dropped: the agent refused it (${message(error)})` : null),
    onFailure: (error) => warn(`hub settle: ${action.rule} for ${action.threadId} failed: ${message(error)}`),
    async afterSent(reply, { id }) {
      out.settled.push({ rule: action.rule, threadId: action.threadId })
      if (options.onSettled !== undefined) void Promise.resolve().then(() => options.onSettled?.(action.threadId)).catch((error: unknown) => warn(`hub settle: the curator for ${action.threadId} failed: ${message(error)}`))
      if (reply.archived === true) await put(`${id}:archive`, { threadId: action.threadId, rule: 'archive-quiet', key: null, value: null, at: options.now().toISOString(), status: 'sent' }).catch((error: unknown) => warn(`hub settle: the archive of ${action.threadId} was not recorded: ${message(error)}`))
      await stopWakes(action, out)
      await readyAfterSettle(action)
    },
  })

  /** After a done or superseded settle, an `active` story marker with no other live thread becomes `ready`, so the row stops reading stuck. A failure is a warning; the settle stands. */
  async function readyAfterSettle(action: SettleAction): Promise<void> {
    const rule: string = action.rule
    if (options.markers === undefined || (rule !== 'settle-on-done' && rule !== 'settle-superseded')) return
    try {
      if (!(await options.holds())) return
      const view = await viewOf()
      if (view.threads.some((t) => t.threadId !== action.threadId && subjectOf(t.threadId) === action.subject && t.settledAt === null && t.archivedAt === null && t.deletedAt === null)) return
      const result = await markSettledStoryReady({ gh: options.markers, now: options.now, warn }, view.github.issues.find((i) => i.key === action.subject), `Marked ready by ${action.rule} (thread ${action.threadId})`)
      if (result === 'written') warn(`hub settle: ${action.subject} marked ready after ${action.rule} for ${action.threadId}`)
    } catch (error) {
      warn(`hub settle: the ready marker for ${action.subject} was not written: ${message(error)}`)
    }
  }

  /** Deliberately not guarded by `holds()`: the settle is already out, and the next owner of the class would not know this thread still needs its check-backs deleted and its PR watches stopped. The cleanup follows the settle and never undoes it: a failure is a note. */
  async function stopWakes(action: SettleAction, out: SettlePass): Promise<void> {
    try {
      if (options.serves !== undefined && !(await options.serves(action.threadId, 'stop-wakes'))) {
        warn(`hub settle: stop-wakes not sent for ${action.threadId}: the agent does not serve it`)
        out.cleanup.push({ threadId: action.threadId, notes: ['stop-wakes not sent: the agent does not serve it'] })
        return
      }
      const reply = await options.threads.command(action.threadId, 'stop-wakes')
      out.cleanup.push({ threadId: action.threadId, notes: reply.notes ?? [] })
    } catch (error) {
      warn(`hub settle: stop-wakes for ${action.threadId} failed: ${message(error)}`)
      out.cleanup.push({ threadId: action.threadId, notes: [`stop-wakes failed: ${message(error)}`] })
    }
  }

  /**
   * docketship#4824: one `verify-armed` record each time a repo's policy gains or drops `verify`, so the derive can tell a claim settled before the repo set it from one settled with no run.
   * A write that fails is a warning, and the next pass writes it.
   */
  async function recordArmings(view: HubWorld): Promise<void> {
    const byThread = settleLedger.reads(view.ledger.automation).byThread
    for (const [repo, policy] of Object.entries(view.policy?.repos ?? {})) {
      const subject = verifyArmedSubject(repo)
      const value = verifyArmingDue(policy.verify !== undefined, byThread.get(subject) ?? [])
      if (value === null) continue
      const at = options.now().toISOString()
      try {
        await put(`${HUB_ID}${subject}:${at}`, { threadId: subject, rule: 'verify-armed', key: null, value, at, status: 'sent' })
      } catch (error) {
        warn(`hub settle: ${subject} ${value} was not recorded: ${message(error)}`)
      }
    }
  }

  /** The verify runs in flight, by thread and claim. A pass starts a run and returns; `idle()` waits for them. */
  const verifying = new Map<string, Promise<void>>()
  let verifyWrites = 0

  /** One `verify-gate` record per state change, so the gate's history stays in the ledger. `at` rises by a millisecond when the clock has not, so the newest record is the newest state. */
  async function recordGate(action: VerifyAction, state: VerifyState): Promise<void> {
    const prior = [...own.values()].filter((r) => r.rule === 'verify-gate' && r.threadId === action.threadId).reduce((latest, r) => Math.max(latest, Date.parse(r.at)), 0)
    const at = new Date(Math.max(options.now().getTime(), prior + 1)).toISOString()
    verifyWrites += 1
    await put(`${HUB_ID}verify:${action.threadId}:${action.claim}:${verifyWrites}`, { threadId: action.threadId, rule: 'verify-gate', key: action.claim, value: formatVerifyValue(state), at, status: 'sent' })
  }

  /** The state a verify outcome records: the first failure is `sent-back` (the next pass sends the tail), the second `failed`; a claim at the head the first attempt failed at is `failed` with no run. */
  function stateOf(action: VerifyAction, outcome: VerifyOutcome): VerifyState {
    if (outcome.kind === 'not-run') return { kind: 'not-run', why: outcome.why }
    const { report } = outcome
    if (report.timedOut) return { kind: 'not-run', why: 'timeout' }
    if (report.sameHead === true) return { kind: 'failed', headSha: report.sha, tail: previousTail(action) }
    if (report.code === 0) return { kind: 'passed', headSha: report.sha }
    return action.attempt === 1 ? { kind: 'sent-back', headSha: report.sha, code: report.code, cutLines: report.cutLines, tail: report.tail } : { kind: 'failed', headSha: report.sha, tail: report.tail }
  }
  /** The output the first attempt's `sent-back` record kept, for a second claim that changed nothing. */
  function previousTail(action: VerifyAction): string {
    const sent = [...own.values()].filter((r) => r.rule === 'verify-gate' && r.threadId === action.threadId && (r.value ?? '').startsWith('sent-back:')).at(-1)
    const value = sent?.value ?? ''
    const split = value.indexOf('\n')
    return split < 0 ? '' : value.slice(split + 1)
  }

  /**
   * docketship#4089: runs the repo's verify command for a done claim, or records a run past its deadline as `not-run`. The run is not awaited by the pass, so a long command does not hold the other threads' settles; its result is a record, and the
   * rule reads that record on the next pass. A thread with no branch, an agent the hub cannot reach and an agent that finds no worktree record `not-run`.
   */
  async function verifyGate(action: VerifyAction): Promise<void> {
    if (!(await options.holds())) return
    if (!(await stillDue(action))) return
    const key = `${action.threadId}|${action.claim}`
    if (verifying.has(key)) return
    if (action.expire === true) return recordGate(action, { kind: 'not-run', why: 'timeout' })
    const run = options.verify
    if (action.branch === null) return recordGate(action, { kind: 'not-run', why: 'no-worktree' })
    if (run === undefined) return recordGate(action, { kind: 'not-run', why: 'agent-offline' })
    const branch = action.branch
    const limit = action.timeoutMs + VERIFY_DEADLINE_MARGIN_MS
    await recordGate(action, { kind: 'running', attempt: action.attempt, by: new Date(options.now().getTime() + limit).toISOString() })
    const started = withRunLimit(run({ threadId: action.threadId, repo: action.repo, branch, cmd: action.cmd, timeoutMs: action.timeoutMs, previousSha: action.previousSha }), limit)
      .then((outcome): VerifyState => stateOf(action, outcome))
      .catch((error: unknown): VerifyState => {
        if (!(error instanceof RunLimitError)) warn(`hub settle: verify for ${action.threadId} failed: ${message(error)}`)
        return { kind: 'not-run', why: error instanceof RunLimitError ? 'timeout' : 'agent-offline' }
      })
      .then((state) => recordGate(action, state))
      .catch((error: unknown) => warn(`hub settle: the verify result for ${action.threadId} was not recorded: ${message(error)}`))
      // The record moves no row, so the feed names no changed subject: carry this one, and run a pass, so the next rule (the send-back or the settle) reads the result.
      .then(() => {
        carry.add(action.subject)
        armRetry(options.now().getTime())
      })
      .finally(() => void verifying.delete(key))
    verifying.set(key, started)
  }

  async function settle(action: SettleAction, out: SettlePass): Promise<void> {
    if (!(await options.holds())) return
    if (!(await stillDue(action))) return
    // The claim comes before the record, as the bridge's `sendAfterRecord`: a process that loses it writes nothing, and one cut off from the store sends nothing. `setCancelledStoryReady` is not idempotent, so two processes must not both run it.
    // The record comes first: a crash after the send leaves a record, so the rule does not fire twice, and a restart resends from it.
    // A failed delivery leaves the record `pending`, as the bridge does: `due()` counts a record of any status, so dropping it would spend the rule for good. The resend backs off and drops it only when the thread is no longer due.
    try {
      const result = await startDelivery(delivery, { effect: effectOf(action), create: () => ({ id: newId(), record: baseOf(action), payload: { action } }), ...sendOf(action, out) })
      if (result.outcome === 'store-down') warn(`hub settle: ${action.rule} for ${action.threadId} not sent: ${result.detail}`)
      else if (result.outcome === 'failed') armRetry(result.retryAt)
      else if (result.outcome === 'lost') armRetry(backoffUntil(options.now(), 1))
    } catch (error) {
      if (!(error instanceof MarkFailed)) throw error
      warn(`hub settle: ${action.rule} for ${action.threadId} failed: ${error.message}`)
      armRetry(backoffUntil(options.now(), 1))
    }
  }

  /**
   * The hub's own pending records (a failed send, a crash between the record and the command, or a lease lost between them), as the bridge's `retryPending` and `resend`: a send waits out
   * its backoff; a record no longer due is dropped; a record spent after the attempt limit is dropped, except `settle-cancelled`, which keeps retrying because its story marker
   * and thread must both end up settled. A resend goes out only while the record's claim is still the hub's.
   */
  async function resendPending(ledger: { automation: readonly AutomationRecord[] }, out: SettlePass): Promise<void> {
    retryAt = null
    // docketship#2633: a writer that keeps the pending index lists only the records still pending; this runner's own newest records lie over them.
    const records = options.automation.pending === undefined ? settleLedger.reads(ledger.automation).pending : [...(await options.automation.pending()).filter((r) => !own.has(r.commandId ?? '')), ...[...own].filter(([, r]) => r.status === 'pending').map(([id, r]) => ({ ...r, commandId: id }))]
    for (const record of records) {
      const id = record.commandId
      const action = record.payload?.action
      if (id === undefined || !id.startsWith(HUB_ID) || record.status !== 'pending' || action === undefined || !isSettleAction(action)) continue
      const what = `${action.rule} for ${action.threadId}`
      const attempts = record.attempts ?? 1
      let result
      try {
        result = await resendDelivery(delivery, record, id, {
          exempt: action.rule === 'settle-cancelled',
          // A spent record stays spent for its own rule and key (`due()` counts a record of any status).
          spent: (limit) => ({ warn: `hub settle: ${what} dropped after ${limit} failed sends`, failed: (m) => `hub settle: the spent ${what} record was not dropped: ${m}` }),
          effect: effectOf(action),
          before: async () => ((await stillDue(action, id)) ? 'go' : { drop: { reason: 'no-longer-due', warn: `hub settle: ${what} dropped, no longer due on the newest state`, failed: (m) => `hub settle: the stale ${what} record was not dropped: ${m}` } }),
          // As the bridge's `fenceResend`: a held claim is confirmed with the attempt number; a record with none claims now.
          fence: (status, source) => {
            if (source === 'confirm') warn(`hub settle: resend of ${what} skipped: its claim is ${status}`)
            return 'skip'
          },
          payload: (claim) => ({ action, ...(claim === undefined ? {} : { claim }) }),
          ...sendOf(action, out),
        })
      } catch (error) {
        if (!(error instanceof MarkFailed)) throw error
        warn(`hub settle: ${what} failed: ${error.message}`)
        result = { outcome: 'failed' as const, id, error, retryAt: backoffUntil(options.now(), attempts + 1) }
      }
      if (result.outcome === 'wait') armRetry(result.readyAt)
      else if (result.outcome === 'stop') return
      else if (result.outcome === 'failed' || result.outcome === 'lost') {
        armRetry(result.outcome === 'failed' ? result.retryAt : backoffUntil(options.now(), attempts + 1))
        warn(`hub settle: resend of ${what} failed; it stays pending`)
      }
    }
  }

  /** The bridge's `reconcileArchives`: a thread T3 lists settled and not archived, whose newest settle record is newer than any archive record, is settled again so the agent applies the archive rule. */
  async function reconcileArchives(threads: readonly ThreadFacts[], reads: SettleReads, launchedByDocketship: (threadId: string) => boolean, out: SettlePass): Promise<void> {
    const { settles, archives, asked } = reads
    const nowMs = options.now().getTime()
    let sent = 0
    for (const thread of threads) {
      if (closed || sent >= ARCHIVES_PER_PASS) return
      if (thread.settledAt === null || thread.archivedAt !== null || thread.deletedAt !== null) continue
      const settle = settles.get(thread.threadId)
      if (settle === undefined || (archives.get(thread.threadId) ?? 0) >= settle.at) continue
      // docketship#4926: the rule first, as it reads no message; most settled threads that stay listed were settled under a rule that does not archive.
      if (!ARCHIVE_SETTLE_RULES.has(settle.rule) || activityOf(thread) > settle.at) continue
      // An ask older than the newest settle belongs to an earlier settle, so its count starts over.
      const found = asked.get(thread.threadId)
      const ask = found !== undefined && found.at >= settle.at ? found : undefined
      // docketship#3240: an ask that spent its asks before the refusal was handled stays `pending` for good; on a pinned or Do-not-settle thread it is dropped here, with no command.
      if (ask !== undefined && ask.attempts >= MAX_ARCHIVE_ASKS && (thread.pinnedAt != null || thread.autoSettleDisabledAt != null)) {
        warn(`hub settle: the archive ask for ${thread.threadId} dropped: the thread is pinned or marked Do not settle`)
        await mark(`${HUB_ID}archive:${thread.threadId}`, 'dropped')
        continue
      }
      if (ask !== undefined && (ask.attempts >= MAX_ARCHIVE_ASKS || nowMs - ask.at < ARCHIVE_RETRY_MS)) continue
      const launched = launchedByDocketship(thread.threadId)
      // docketship#4926: `quietEnoughToArchive` is false for a thread docketship did not launch or that is not quiet on its own, whatever `parked` reads, so those are not asked about.
      // `settle-closed` is an exception: the closed-subject sweep already proved the work is closed/merged, so its old ending does not block archiving.
      if (!launched || (settle.rule !== 'settle-closed' && !threadQuietToArchive(thread, quietThreads))) continue
      const parked = settle.rule === 'settle-closed' ? null : ((await options.parked?.(thread.threadId).catch(() => undefined)) ?? null)
      if (!quietEnoughToArchive({ rule: settle.rule, thread, parked, launchedByDocketship: launched }, quietThreads)) continue
      if (!(await options.holds())) return
      // The ask is one record per thread, rewritten on each retry, and recorded before the command so a restart after the send finds it. It becomes `sent` only when the agent's reply says it archived the thread, so a thread the owner archived by hand is never recorded as the hub's.
      const askId = `${HUB_ID}archive:${thread.threadId}`
      await put(askId, { threadId: thread.threadId, rule: 'archive-quiet', key: null, value: null, at: options.now().toISOString(), status: 'pending', attempts: (ask?.attempts ?? 0) + 1 })
      try {
        const reply = await options.threads.command(thread.threadId, 'settle', undefined, undefined, undefined, undefined, settle.rule)
        out.archived.push(thread.threadId)
        sent += 1
        if (reply.archived === true) await mark(askId, 'sent')
      } catch (error) {
        // docketship#3240: the agent refuses a pinned or Do-not-settle thread on every pass (docketship#3231), so the ask is dropped on the first refusal. A dropped archive-quiet record reads as an archive above and stops further asks until a newer settle.
        if (isPinRefusal(error)) {
          warn(`hub settle: the archive of ${thread.threadId} dropped: the agent refused it (${message(error)})`)
          await mark(askId, 'dropped')
        }
        else warn(`hub settle: the archive of ${thread.threadId} failed; the next pass tries again: ${message(error)}`)
      }
    }
  }

  /** One pass: resend the hub's pending records, settle each due thread, then reconcile archives. With the lease not held it reads nothing and sends nothing. */
  async function pass(): Promise<SettlePass> {
    const out: SettlePass = { settled: [], archived: [], cleanup: [] }
    if (running) return out
    if (!(await options.holds())) {
      // A pass that did nothing must not count as the last look at these inputs, or a lease taken later waits for the sources to change.
      lastVersion = null
      return out
    }
    await options.claims?.retryReleases?.()
    running = true
    try {
      // The feed is drained only by a pass that holds the lease, so a subject taken here is evaluated here; a pass that fails keeps them for the next one.
      const batch = await options.sources.rowFeed.take(FEED_CONSUMER)
      // docketship#4855: a lesson has no derived row, so the feed never names a promote thread's subject. Its launch record does.
      const promoting = promotingIn(options.sources.ledger().launches)
      working = new Set([...batch.subjects, ...carry, ...promoting])
      carry = new Set(working)
      const first = await current(working)
      await recordArmings(first.d)
      await resendPending(first.d.ledger, out)
      const seen = new Set(out.settled.map((s) => s.threadId))
      const actions = out.settled.length === 0 ? first.actions : (await current(working)).actions
      const owed = new Set<SubjectKey>()
      for (const action of actions) {
        if (seen.has(action.threadId)) continue
        seen.add(action.threadId)
        owed.add(action.subject)
        if (action.rule === 'verify-gate') await verifyGate(action)
        else await settle(action, out)
      }
      if (sweep !== null) {
        sweep.moved(batch.subjects)
        const closed = await sweep.due(await viewOf(), options.sources.rowFeed.rowOf)
        for (const action of closed.actions) {
          if (seen.has(action.threadId)) continue
          seen.add(action.threadId)
          await settle(action, out)
        }
        // The read cap left candidates over, and no source may move before the next minute.
        if (closed.more) armRetry(options.now().getTime() + 60_000)
      }
      carry = owed
      const last = await viewOf()
      await reconcileArchives(last.threads, settleLedger.reads(last.ledger.automation), (threadId) => launchedThreadIds(last.ledger).has(threadId), out)
      await options.afterWrite?.().catch((error: unknown) => warn(`hub settle: the ledger was not re-read: ${message(error)}`))
    } finally {
      running = false
    }
    return out
  }

  const guarded = async (): Promise<void> => {
    try {
      await pass()
    } catch (error) {
      warn(`hub settle: a pass failed: ${message(error)}`)
    }
  }
  const schedule = (): void => {
    if (closed || timer !== null) return
    timer = setTimeout(() => {
      timer = null
      const version = options.sources.version?.() ?? null
      const retryDue = retryAt !== null && options.now().getTime() >= retryAt
      const run = version === null || version !== lastVersion || retryDue ? guarded().then(() => { lastVersion = version }) : Promise.resolve()
      void run.then(schedule)
    }, SETTLE_DELAY_MS)
    timer.unref()
  }

  return {
    pass,
    /** Resolves when every verify run a pass started has recorded its result. Tests await it; the runner's timer does not. */
    idle: async (): Promise<void> => void (await Promise.all([...verifying.values()])),
    start(): void {
      if (!closed) schedule()
    },
    close(): void {
      closed = true
      if (timer !== null) clearTimeout(timer)
      timer = null
    },
  }
}
