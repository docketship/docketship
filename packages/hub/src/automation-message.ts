// docketship#2256 (reqts/hub-automation.md, story 4): the hub runs the message class while it holds `automation:owner:message`.
// The rules are the bridge's own: `due()` (goal, nudge, wake, stop-wakes) and `handActions` (settle-hand and the hand nudge) fed with the hub's world (`hubWorld`) and the rows of the subjects its row feed names, plus settle-undelivered, which the wake send's failure path creates.
// Effects go through the agent link: `message` (with the hub's own command and message ids, so a resend is the same T3 dispatch), `settle` and `stop-wakes`.
// Every effect is behind `holds()` (checked immediately before it, after each await), a shared `effect:<subject>:<kind>:<instance>` claim, and a pending record in the shared `automation` set that carries `{action, claim}`,
// so a bridge or a restarted hub resends from it. A failed send stays `pending` and retries on the bridge's backoff; a record spent after the attempt limit is dropped, as the bridge drops it.
// Only a thread docketship launched gets a goal, a row nudge or a wake. A hand thread (no launch record) gets only the hand rules, whose subject is `hand:<threadId>`.
// The hand guard fails closed: a thread holds a request unless its agent reported `pendingRequest: false` (`pendingRequestThreads`).
import { isProviderDisabled } from './provider-disabled.js'
import { WAKE_TIMEOUT_MS, actionRowOf, due, newestSentWakeValue, newestWakeValue } from '../../../src/core/automation.ts'
import { mergeVerdictIn, mergeVerdictText } from '../../../src/core/facts.ts'
import { handActions } from '../../../src/core/hand-actions.ts'
import { handGuardReason, prReadBackoffMs, sameAction, stopWakesFailures, undeliveredSubject, wakeEvent } from '../../../src/core/message-rules.ts'
import { withReadyChecks } from '../../../src/core/checks.ts'
import type { AutomationAction, AutomationRecord, GithubSnapshot, LaunchRecord, LedgerSnapshot, PolicySnapshot, PrSnapshot, Row, SubjectKey } from '../../../src/core/model.ts'
import { allLaunches, launchedThreadIds } from './launch-lists.ts'
import { bind, newestAssistantMessage, parkedDecision } from '../../../src/core/work.ts'
import { budgetStoriesOf, describeHit, type StoryBudget } from '../../../src/budget/story-budget.ts'
import type { ProviderProfile } from '../../../src/core/provider-profile.ts'
import { effectRefOf, type EffectClaims, type EffectRef } from '../../../src/state/effect-claims.ts'
import { ENDING_NUDGE, ENDING_NUDGE_AUTOSTART } from '../../../src/t3/ending.ts'
import { isMachineOffline } from './agent-command-error.ts'
import { LEASE_LOST, backoffUntil, isPinRefusal, isSpent, repeatsLastError, resendDelivery, startDelivery, type Delivery, type DeliveryDeps, type SendHooks } from './automation-delivery.ts'
import { buildLedgerFacts, LedgerFactsMemo, overlayFacts, type LedgerFacts } from '../../../src/core/ledger-facts.ts'
import { isHandAction, isMessageRule, liveMessageActions, foreignThreadsOf, needsLaunch } from './automation-live.ts'
import { scopedDueInput } from './automation-scope.ts'
import { hubWorld, type HubWorld, type AutomationSources, type HubRead } from './automation-world.ts'
import type { RowFeed } from './row-feed.ts'
import type { MessageInput, StopWakesPr, ThreadVerb } from './agent-link.ts'
import type { AutomationWriter } from './row-thread-verbs.ts'
import type { HeldThread } from './thread-store.ts'

const SETTLE_DELAY_MS = 5_000
/** docketship#5286: how long a ref that read open, or failed to read, is left before it is read again. */
const REF_AGAIN_MS = 30 * 60_000
/** The bridge's refresh is clock-driven too (nudge and hand idle deadlines, the wake timeout), so a pass runs at least this often even when no source moved. */
const TICK_MS = 60_000
/** The commandId prefix of the records this runner writes, so it finds its own pending records after a restart and a bridge's records stay the bridge's. */
const HUB_ID = 'hub:'
/** The feed consumer name of this runner: its own pending set, so the runners of one hub each see every changed subject. */
const FEED_CONSUMER = 'message'
/** The T3 command and message ids are the record id without the prefix. */
const t3IdOf = (id: string): string => (id.startsWith(HUB_ID) ? id.slice(HUB_ID.length) : id)

/** The bridge's type lists settle-hand with the other settle rules in one union member, so the hand settle is spelled out. */
type HandSettle = { rule: 'settle-hand'; threadId: string; subject: SubjectKey }
type MessageAction = Extract<AutomationAction, { rule: 'goal' | 'nudge' | 'wake' | 'stop-wakes' | 'settle-undelivered' }> | HandSettle
type WakeAction = Extract<AutomationAction, { rule: 'wake' }>
const isMessageAction = (action: AutomationAction): action is MessageAction => isMessageRule(action.rule)
/** The inputs the bridge has and the hub does not (or does not have everywhere): every one must be wired for the class to run (`missingMessageInputs`). */
export interface MessageInputs {
  /** The threads that hold, or may hold, a pending runtime request: the hand guard fails closed on them (`pendingRequestThreads`, from the agents' report). */
  pendingRequests: () => Promise<ReadonlySet<string>> | ReadonlySet<string>
  /** The Wake turn's text for a PR event, through the personal and repo template layers (`createWakeText`). */
  wakeText: (input: { subject: string; pr: { repo: string; url: string }; event: string; title: string; merge?: string; profile?: ProviderProfile; /** docketship#2977: true when the thread's agent runs on another machine than the hub, so its picker commands name `node` and not the hub's execPath. */ remote?: boolean; /** docketship#3686: the `cli.js` the remote thread's agent reported; the wake names it after `node` in place of the hub's own. */ cliPath?: string }) => Promise<string>
  /** The id of the user message T3 holds for `messageId`, or null: a wake whose receipt is missing is not sent. */
  wakeReceipt: (threadId: string, messageId: string) => Promise<string | null>
  /** The bridge's `endingNudges`: false sends no generic ending nudge and marks its record `dropped` (docketship#4416). A nudge with its own text goes either way. */
  endingNudges: boolean
}

const REQUIRED_INPUTS = ['pendingRequests', 'wakeText', 'wakeReceipt', 'endingNudges'] as const

/** The names of the inputs `inputs` leaves out; empty when the runner can be built. */
export const missingMessageInputs = (inputs: { [K in keyof MessageInputs]?: MessageInputs[K] | undefined } | undefined): string[] => REQUIRED_INPUTS.filter((name) => inputs?.[name] === undefined)

export interface MessageRunnerOptions {
  /** docketship#2337: the journal's hook for each delivery attempt and drop (`journal-writers.ts`). Absent: none is written. */
  journal?: DeliveryDeps['journal']
  /** docketship#2648: the rules read the rows of the subjects `rowFeed` names, the subjects this runner still owes work on, and the live threads' subjects (a deadline passing changes no row); the runner derives no row. */
  sources: Pick<AutomationSources, 'github' | 'threads' | 'ledger' | 'policy' | 'version'> & { rowFeed: RowFeed }
  /** docketship#5334: called with each hand thread `handActions` left out of `settle-hand` and why, so the hub can leave the reason in the thread's `hand:` row log. Absent: no hold is logged. */
  onHandHold?: (threadId: string, reason: string) => void
  /** Called with the subjects each evaluation read. Tests count them. */
  onEvaluate?: (subjects: ReadonlySet<SubjectKey>) => void
  /** True while the store still names this hub as the message class's owner (`HubOwnerLeases.holds('message')`). Called immediately before every effect. */
  holds: () => Promise<boolean>
  threads: {
    list(): Promise<HeldThread[]>
    get(threadId: string): Promise<HeldThread | undefined>
    /** docketship#3686: the `cli.js` path the machine's agent reported in hello, or undefined. Absent: a remote wake names the hub's own path. */
    cliPathOf?(machineId: string): string | undefined
    message(threadId: string, input: MessageInput): Promise<void>
    command(threadId: string, verb: ThreadVerb, text?: string, modelSelection?: undefined, candidates?: undefined, pr?: StopWakesPr, rule?: string): Promise<{ notes?: string[] | undefined; archived?: boolean | undefined }>
  }
  /** The shared `automation` set, where the outbox records go. */
  automation: AutomationWriter
  /** The shared effect claims (the bridge's `effect:<subject>:<kind>:...`), taken before each effect. Null: none are taken. */
  claims: (Pick<EffectClaims, 'claim' | 'confirm' | 'release'> & Partial<Pick<EffectClaims, 'retryReleases'>>) | null
  inputs: MessageInputs
  /** Whether the agent holding the thread names `stop-wakes` in its hello's `commandKinds`. Absent: sent. */
  serves?: (threadId: string, kind: 'stop-wakes') => Promise<boolean>
  /** The story budget (`budgetRefusal`): a send to a story whose budget is spent is skipped. Absent: sends go out, as the bridge's without one. */
  storyBudget?: Pick<StoryBudget, 'check'>
  /** The provider profile of a thread's sent model, for the `/goal` rule (the bridge's `providerOf`). Absent: none. */
  providerOf?: (threadId: string) => Promise<ProviderProfile | undefined> | ProviderProfile | undefined
  /** docketship#2977: the machine id the hub runs on (the id its own agent reports). A wake for a thread whose agent reports another machine id is sent with `remote: true`. Absent: no thread is remote. */
  hubMachine?: string
  /** The model a follow-up runs with; undefined leaves the thread on its own model, as the hub's `reply` verb. */
  followUpModel?: (threadId: string) => Promise<MessageInput['modelSelection']>
  /** Returns an undelivered story to ready (the bridge's `readyStory`). Absent: a settle-undelivered fails. */
  readyStory?: (subject: string) => Promise<void>
  /** The state of a PR, for stop-wakes. Absent: stop-wakes fails its read. */
  prState?: (pr: { repo: string; number: number }) => Promise<'OPEN' | 'MERGED' | 'CLOSED'>
  /** docketship#5286: the state of the ref a PR row's thread waits on (`readRefState`). Absent: no closed-ref message goes out. */
  refState?: (ref: { repo: string; number: number }) => Promise<'open' | 'closed'>
  /** Runs after a pass's writes so the merged ledger holds them before the next pass reads it (`HubLedger.settle`). */
  afterWrite?: () => Promise<void>
  newId: () => string
  now: () => Date
  warn?: (message: string) => void
}

export interface MessagePass {
  /** The rules a pass sent, in order, with their thread. */
  sent: Array<{ rule: string; threadId: string }>
  /** The threads a wake was given up on and settled for (settle-undelivered). */
  undelivered: string[]
}

type Outcome = 'sent' | 'skipped' | 'failed' | 'lost'
type Rec = { threadId: string; rule: AutomationRecord['rule']; key: string | null; value: string | null }

/** A lease lost mid-effect: the record stays `pending` for the next owner and nothing more is sent. */
class LeaseLost extends Error {
  override name = 'LeaseLost'
}

/** docketship#4416: the generic ending nudge while `endingNudges` is off. Nothing is sent, so its record is marked `dropped`, never `sent`. */
class EndingNudgeOff extends Error {
  override name = 'EndingNudgeOff'
}

export function createMessageRunner(options: MessageRunnerOptions) {
  const warn = options.warn ?? (() => undefined)
  const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
  const newId = (): string => `${HUB_ID}${options.newId()}`
  const { inputs } = options
  /** The records this runner wrote, newest state, laid over the merged ledger: the ledger refreshes on its own poll and may not hold them yet. */
  const own = new Map<string, AutomationRecord>()
  let running = false
  let closed = false
  /** docketship#5286: each waited-on ref that did not read closed, with the time of its next read. */
  const refAgain = new Map<string, number>()
  /** The refs that read closed: kept, since a reopened one returns to the open snapshot, which takes the message off. */
  const refsClosed = new Set<string>()
  async function refClosed(ref: { repo: string; number: number }): Promise<boolean> {
    const name = `${ref.repo}#${ref.number}`.toLowerCase()
    if (refsClosed.has(name)) return true
    if (options.refState === undefined || options.now().getTime() < (refAgain.get(name) ?? 0)) return false
    try {
      if ((await options.refState(ref)) === 'closed') {
        refsClosed.add(name)
        return true
      }
    } catch (error) {
      warn(`hub message: the state of ${name} was not read: ${message(error)}`)
    }
    refAgain.set(name, options.now().getTime() + REF_AGAIN_MS)
    return false
  }
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastVersion: string | null = null
  let lastPassAt = 0
  /** When the earliest pending record's backoff ends; the timer runs a pass then even if the sources hold still. */
  let retryAt: number | null = null
  /** Subjects with a message action due at the last pass: the next pass reads them again until a record (or a changed row) takes the action off. */
  let carry = new Set<SubjectKey>()
  /** The subjects this pass evaluates: the feed's changed subjects and `carry`. Set at the start of a pass; an evaluation outside a pass names its own. */
  let working: ReadonlySet<SubjectKey> = new Set()
  const retrySoon = (at: number): void => {
    retryAt = retryAt === null ? at : Math.min(retryAt, at)
  }

  /** Throws `LeaseLost` unless the store still names this hub the owner: asked immediately before each store write and each external read that can write (the budget check parks through GitHub). */
  const stillHeld = async (): Promise<void> => {
    if (!(await options.holds())) throw new LeaseLost()
  }
  /** Bumped by each write this runner makes, so a memoised derive is not reused across it. */
  let writes = 0
  const put = async (id: string, record: AutomationRecord): Promise<void> => {
    await stillHeld()
    await options.automation.record(id, record)
    writes += 1
    own.set(id, record)
  }
  const mark = async (id: string, status: 'sent' | 'dropped', record?: AutomationRecord): Promise<void> => {
    await stillHeld()
    await options.automation.mark(id, status, record)
    writes += 1
    const base = own.get(id) ?? record
    if (base !== undefined) own.set(id, { ...base, status })
  }
  /**
   * docketship#4743: the ledger's records read once per list the source hands over (`factsMemo`), and this runner's own records laid over them once per (write, `without`), so a pass over an unchanged ledger copies and
   * walks nothing. A record the ledger already holds under an id this runner wrote, or under `without`, forces one filtering walk, as the filter below always did.
   */
  const factsMemo = new LedgerFactsMemo()
  let overlays: { base: LedgerFacts; writes: number; byWithout: Map<string, LedgerFacts> } | null = null
  const factsOf = (ledger: LedgerSnapshot, without?: string): LedgerFacts => {
    const base = factsMemo.of(ledger.automation)
    if (overlays === null || overlays.base !== base || overlays.writes !== writes) overlays = { base, writes, byWithout: new Map() }
    const key = without === undefined ? '' : `w:${without}`
    const held = overlays.byWithout.get(key)
    if (held !== undefined) return held
    const laid = [...own].filter(([id]) => id !== without).map(([id, r]) => ({ ...r, commandId: id }))
    const hidden = [...own.keys(), ...(without === undefined ? [] : [without])]
    // The filter drops a record with no command id while `without` is unset, so such a record forces the walk too.
    const hits = hidden.some((id) => base.hasCommandId(id)) || (without === undefined && base.unnamed)
    const facts = hits ? buildLedgerFacts([...base.records.filter((r) => !own.has(r.commandId ?? '') && r.commandId !== without), ...laid]) : overlayFacts(base, laid)
    overlays.byWithout.set(key, facts)
    return facts
  }
  const ledgerOf = (ledger: LedgerSnapshot, without?: string): { ledger: LedgerSnapshot; facts: LedgerFacts } => {
    const facts = factsOf(ledger, without)
    return { ledger: { ...ledger, automation: facts.records }, facts }
  }

  interface Current {
    actions: MessageAction[]
    /** The world of this read with the runner's own records laid over its ledger, and the rows of the subjects this read evaluated. */
    d: HubWorld & { rows: Row[] }
    /** One row by key, from the feed. */
    rowOf: (key: SubjectKey) => Row | undefined
    held: Map<string, HeldThread>
    pending: ReadonlySet<string>
    launches: readonly LaunchRecord[]
    /** The hand guard's verdict for a thread on this read; null when no check holds it. */
    guard(threadId: string): string | null
  }

  /** The derive of this pass, reused while the sources' version and this runner's writes hold still (sources with no version are always read again). */
  let memo: { key: string; value: Current } | null = null

  /** The message actions due on the hub's newest inputs; `without` leaves one record out, so a pending record does not hide the action it stands for. */
  async function current(subjects: ReadonlySet<SubjectKey>, without?: string, read: HubRead = 'shared'): Promise<Current> {
    const version = options.sources.version?.() ?? null
    // A shared read may answer an older version's derive, so its memo never answers an exact read. The memo holds one subject set.
    const key = `${version ?? ''}|${writes}|${without ?? ''}|${read}|${[...subjects].sort().join('\u0000')}`
    if (version !== null && memo?.key === key) return memo.value
    const value = await derive(subjects, without, read)
    // A read that straddled a write or a source move is not kept.
    memo = version !== null && options.sources.version?.() === version ? { key, value } : null
    return value
  }

  async function derive(subjects: ReadonlySet<SubjectKey>, without: string | undefined, read: HubRead): Promise<Current> {
    const base = await hubWorld(options.sources, options.now(), read)
    const { ledger, facts } = ledgerOf(base.ledger, without)
    const world: HubWorld = { ...base, ledger }
    const rowOf = options.sources.rowFeed.rowOf
    const scope = scopedDueInput(world, subjects, rowOf, { live: true })
    options.onEvaluate?.(scope.subjects)
    const d = { ...world, rows: scope.rows }
    const held = new Map((await options.threads.list()).map((t) => [t.threadId, t]))
    const pending = await inputs.pendingRequests()
    const foreign = foreignThreadsOf(ledger)
    const launches = allLaunches(ledger)
    // A task list the hub cannot read for a thread (the thread is not held) reads as null, and the guard fails closed on it.
    const guard = (threadId: string): string | null => {
      const thread = held.get(threadId)
      return handGuardReason({ scheduled: thread?.scheduledTasks === undefined ? null : thread.scheduledTasks.length > 0, requestPending: pending.has(threadId), foreign: foreign(threadId) })
    }
    const providers = new Map<string, ProviderProfile>()
    if (options.providerOf !== undefined) {
      for (const thread of d.threads) {
        if (thread.settledAt !== null) continue
        const profile = await options.providerOf(thread.threadId)
        if (profile !== undefined) providers.set(thread.threadId, profile)
      }
    }
    const found = due({ ...scope.input, automationIndex: facts, ...(options.providerOf === undefined ? {} : { providers }) }).filter(isMessageAction)
    const handed = handActions(d.t3, ledger, scope.boundAll as ReturnType<typeof bind>, d.at, d.github, facts)
    for (const hold of handed.held) if (hold.hand) options.onHandHold?.(hold.threadId, hold.reason)
    const hand = handed.actions.filter(isMessageAction).filter((a) => guard(a.threadId) === null)
    // docketship#2499: the filter is shared with the shadow (`liveMessageActions`), so the shadow logs only what this derive keeps.
    const actions = liveMessageActions([...found, ...hand], { ...d, facts })
    return { actions, d, rowOf, held, pending, launches, guard }
  }

  const prOf = (prs: readonly PrSnapshot[], ref: { repo: string; number: number }): PrSnapshot | undefined => prs.find((p) => p.repo.toLowerCase() === ref.repo.toLowerCase() && p.number === ref.number)

  /** As the bridge's `stillDue`: the action is due on a fresh derive. A wake also checks the reply and PR head it answers. */
  async function stillDue(action: MessageAction, without?: string): Promise<boolean> {
    // The rows come from the feed, so bring them current before the last check; the world is read as of the same moment.
    await options.sources.rowFeed.settle()
    const c = await current(new Set([action.subject]), without, 'exact')
    if (action.rule === 'wake') {
      const target = c.d.threads.find((t) => t.threadId === action.threadId)
      if (action.sourceMessageId !== undefined && (target === undefined || newestAssistantMessage(target, false)?.id !== action.sourceMessageId)) return false
      const snap = prOf(c.d.github.prs, action.pr)
      if (action.wakeHead !== undefined && snap?.headSha !== action.wakeHead) return false
      if (action.recoveryHead !== undefined) {
        const row = actionRowOf(c.rowOf, action.subject)
        const spent = c.d.ledger.automation.some((r) => r.rule === 'wake' && r.threadId === action.threadId && r.key === `checks:${action.recoveryHead}`)
        // docketship#4563: the recovery wrote `value` from the head read through the repo's check tiers, so the fresh derive reads it through them too.
        const tiered = snap === undefined ? undefined : withReadyChecks(snap, c.d.policy.repos[snap.repo.toLowerCase()]?.checks)
        return !spent && tiered?.headSha === action.recoveryHead && `${tiered.checks}|${tiered.mergeable}` === action.value && row?.state.kind === 'busy' && row.state.work.kind === 'ended' && row.state.work.thread.threadId === action.threadId && row.state.work.ending.kind === 'waiting-on' && row.state.work.ending.wait.kind === 'checks'
      }
    }
    return c.actions.some((candidate) => sameAction(candidate, action))
  }

  /** #1073: a send to a thread whose story budget is spent is skipped. A budget that cannot be read lets the send go out. */
  async function budgetRefusal(action: MessageAction, prs: GithubSnapshot['prs']): Promise<string | null> {
    const budget = options.storyBudget
    if (budget === undefined) return null
    for (const story of budgetStoriesOf(action.subject, prs)) {
      // `check` parks the story through GitHub on the first hit, an effect of its own.
      await stillHeld()
      try {
        const hit = await budget.check(story, 'send')
        if (hit !== null) return `${story.slice('story:'.length)}: ${describeHit(hit)}; nothing sent`
      } catch (error) {
        warn(`hub message: story budget for ${story} not read, the ${action.rule} goes out: ${message(error)}`)
      }
    }
    return null
  }

  const effectOf = (action: MessageAction, record: Rec): EffectRef => {
    const kind = action.rule === 'wake' || action.rule === 'nudge' || action.rule === 'goal' ? 'wake' : 'settle'
    const head = action.rule === 'wake' ? (action.wakeHead ?? action.recoveryHead ?? '') : ''
    return effectRefOf(action.subject, kind, record, head)
  }

  /** The T3 dispatch of one message: the follow-up pick comes first, then the lease check, then the send, so no await sits between the check and the command. */
  async function sendMessage(threadId: string, text: string, ids: { commandId: string; messageId: string }): Promise<void> {
    let pick: MessageInput['modelSelection']
    try {
      pick = await options.followUpModel?.(threadId)
    } catch {
      pick = undefined
    }
    if (!(await options.holds())) throw new LeaseLost()
    const input = { text, commandId: t3IdOf(ids.commandId), messageId: t3IdOf(ids.messageId) }
    if (pick === undefined) {
      await options.threads.message(threadId, input)
      return
    }
    try {
      await options.threads.message(threadId, { ...input, modelSelection: pick })
    } catch (error) {
      // A provider instance the thread's project has disabled fails the send; the message goes again on the thread's own model (as `sendFollowUp`).
      if (!isProviderDisabled(error)) throw error
      await options.threads.message(threadId, input)
    }
  }

  /** One agent command, behind the lease check. */
  async function sendCommand(threadId: string, verb: 'settle' | 'stop-wakes', pr?: StopWakesPr, rule?: string): Promise<string[]> {
    if (!(await options.holds())) throw new LeaseLost()
    return (await options.threads.command(threadId, verb, undefined, undefined, undefined, pr, rule)).notes ?? []
  }

  /** The cleanup after a settle-undelivered went out: delete the thread's check-backs and stop its PR watches. The settle is already out and the next owner would not know to do it, so it is not behind the lease (as the settle class's). */
  async function stopWakeSources(threadId: string): Promise<void> {
    try {
      if (options.serves !== undefined && !(await options.serves(threadId, 'stop-wakes'))) {
        warn(`hub message: stop-wakes not sent for ${threadId}: the agent does not serve it`)
        return
      }
      const failed = stopWakesFailures((await options.threads.command(threadId, 'stop-wakes')).notes ?? [])
      // The settle is out and stays out; no record holds this cleanup, so the failure is logged for the thread.
      if (failed.length > 0) warn(`hub message: stop-wakes for ${threadId} left a check-back: ${failed.join('; ')}`)
    } catch (error) {
      warn(`hub message: stop-wakes for ${threadId} failed: ${message(error)}`)
    }
  }

  interface Context {
    prs: GithubSnapshot['prs']
    github: GithubSnapshot
    policy: PolicySnapshot
    ledger: LedgerSnapshot
    launches: readonly LaunchRecord[]
    titleOf: (subject: string) => string
  }
  const contextOf = (c: Current): Context => ({ prs: c.d.github.prs, github: c.d.github, policy: c.d.policy, ledger: c.d.ledger, launches: c.launches, titleOf: (subject) => actionRowOf(c.rowOf, subject)?.title ?? subject })

  /** docketship#2977: whether the thread's agent reports a machine id other than the hub's own (case-insensitive). A thread no agent holds, or a runner with no `hubMachine`, is not remote. */
  async function anotherMachineOf(threadId: string): Promise<string | undefined> {
    if (options.hubMachine === undefined) return undefined
    const held = await options.threads.get(threadId)
    return held !== undefined && held.machineId.toLowerCase() !== options.hubMachine.toLowerCase() ? held.machineId : undefined
  }

  /** The send behind a record, as the bridge's `deliver`. A send that throws is the caller's to record. */
  async function deliver(action: MessageAction, ids: { commandId: string; messageId: string }, ctx: Context, event: string | undefined): Promise<void> {
    switch (action.rule) {
      case 'goal':
        await sendMessage(action.threadId, `/goal ${action.condition}`, ids)
        // docketship#4482: the record reads sent only when T3 holds the message under its dispatched id, as the wake's.
        if ((await inputs.wakeReceipt(action.threadId, t3IdOf(ids.messageId))) !== t3IdOf(ids.messageId)) throw new Error('T3 returned no message receipt for the goal')
        return
      // docketship#4416: `endingNudges` covers the generic ending nudge only; a nudge with its own text (the limit, brief and rebase messages) always goes. Either is `sent` only once T3 holds its message.
      case 'nudge':
        if (action.text === undefined && !inputs.endingNudges) throw new EndingNudgeOff('ending nudges are off')
        await sendMessage(action.threadId, action.text ?? (ctx.launches.some((l) => l.threadId === action.threadId && l.autostart === true) ? ENDING_NUDGE_AUTOSTART : ENDING_NUDGE), ids)
        if ((await inputs.wakeReceipt(action.threadId, t3IdOf(ids.messageId))) !== t3IdOf(ids.messageId)) throw new Error('T3 returned no message receipt for the nudge')
        return
      case 'wake': {
        if (event === undefined) throw new Error('a wake has no event to send')
        const snap = prOf(ctx.prs, action.pr)
        const merge = snap === undefined ? undefined : mergeVerdictText(mergeVerdictIn(snap, ctx.github, ctx.policy, ctx.launches))
        const profile = await options.providerOf?.(action.threadId)
        const machine = await anotherMachineOf(action.threadId)
        const remote = machine !== undefined
        const cliPath = machine === undefined ? undefined : options.threads.cliPathOf?.(machine)
        const text = await inputs.wakeText({ subject: action.subject, pr: action.pr, event, title: ctx.titleOf(action.subject), ...(profile === undefined ? {} : { profile }), ...(merge === undefined ? {} : { merge }), ...(remote ? { remote } : {}), ...(cliPath === undefined ? {} : { cliPath }) })
        await sendMessage(action.threadId, text, ids)
        if ((await inputs.wakeReceipt(action.threadId, t3IdOf(ids.messageId))) !== t3IdOf(ids.messageId)) throw new Error('T3 returned no message receipt for the wake')
        return
      }
      case 'stop-wakes':
        if (options.serves !== undefined && !(await options.serves(action.threadId, 'stop-wakes'))) throw new Error('the agent does not serve stop-wakes')
        // docketship#4457: a reply that reports a failed check-back list or delete is a failed send, so the record stays pending and the command goes again after the backoff.
        const failed = stopWakesFailures(await sendCommand(action.threadId, 'stop-wakes', { repo: action.pr.repo, number: action.pr.number }))
        if (failed.length > 0) throw new Error(`stop-wakes left a check-back: ${failed.join('; ')}`)
        return
      case 'settle-hand':
        await sendCommand(action.threadId, 'settle', undefined, 'settle-hand')
        return
      case 'settle-undelivered':
        if (options.readyStory === undefined) throw new Error('cannot return an undelivered story to ready')
        if (!(await options.holds())) throw new LeaseLost()
        await options.readyStory(action.subject)
        await sendCommand(action.threadId, 'settle', undefined, 'settle-undelivered')
        return
    }
  }

  const delivery: DeliveryDeps = {
    claims: options.claims,
    journal: options.journal,
    holds: options.holds,
    now: options.now,
    put,
    mark: async (id, status, record) => {
      if (status === 'dropped') return mark(id, status, record)
      try {
        await mark(id, status, record)
      } catch (error) {
        // A lease lost since the send leaves the record pending; the next owner resends it with the same ids and T3 dedupes it.
        if (!(error instanceof LeaseLost)) warn(`hub message: the ${record.rule} record for ${record.threadId} was not marked sent, it will be sent again with the same ids: ${message(error)}`)
      }
    },
    warn,
  }

  /** The send behind a record and what follows it. A failure leaves the record `pending` and arms its backoff; a wake to a disabled provider is settled as undelivered instead. */
  const hooksOf = (action: MessageAction, ctx: Context, event: string | undefined, out: MessagePass): SendHooks<void> => ({
    async send({ id, record }) {
      try {
        await deliver(action, { commandId: id, messageId: record.messageId ?? id }, ctx, event)
      } catch (error) {
        if (error instanceof LeaseLost) return LEASE_LOST
        throw error
      }
    },
    // docketship#3234: the agent refused a settle for a pinned or Do-not-settle thread (docketship#3231); a resend would meet the same refusal.
    refusal: (error) =>
      error instanceof EndingNudgeOff
        ? `hub message: nudge for ${action.threadId} dropped: ${message(error)}`
        : (action.rule === 'settle-hand' || action.rule === 'settle-undelivered') && isPinRefusal(error)
          ? `hub message: ${action.rule} for ${action.threadId} dropped: the agent refused it (${message(error)})`
          : null,
    async onFailure(error, { id, record }) {
      warn(`hub message: ${action.rule} for ${action.threadId} failed: ${message(error)}`)
      if (action.rule === 'wake' && /provider instance\b.*\bis disabled/i.test(message(error))) await undelivered(action, id, ctx, out)
      else retrySoon(backoffUntil(options.now(), record.attempts ?? 1))
    },
    async afterSent() {
      out.sent.push({ rule: action.rule, threadId: action.threadId })
      if (action.rule === 'settle-undelivered') await stopWakeSources(action.threadId)
    },
  })

  const outcomeOf = (result: Delivery<void>): Outcome => (result.outcome === 'sent' ? 'sent' : result.outcome === 'lost' ? 'lost' : result.outcome === 'held' || result.outcome === 'skipped' ? 'skipped' : 'failed')

  /** The claim and the record, then the send, as the bridge's `sendAfterRecord`. The claim comes before the record, so a process that loses it writes nothing. */
  async function send(action: MessageAction, event: string | undefined, record: Rec, wantMessageId: boolean, ctx: Context, out: MessagePass): Promise<Outcome> {
    if (!(await options.holds())) return 'lost'
    if (isHandAction(action)) {
      const guard = (await current(new Set([action.subject]))).guard(action.threadId)
      if (guard !== null) return 'skipped'
    }
    if (!(await stillDue(action))) return 'skipped'
    const result = await startDelivery(delivery, {
      effect: effectOf(action, record),
      // The lease may have lapsed during the claim; the claim is freed so the next owner can take it.
      ...(options.claims === null ? {} : { afterClaim: async () => ((await options.holds()) ? null : LEASE_LOST) }),
      create: () => {
        const id = newId()
        return { id, record: { ...record, messageId: wantMessageId ? t3IdOf(newId()) : null }, payload: { action, ...(event === undefined ? {} : { event }) } }
      },
      onWriteError: (error, id) => {
        if (error instanceof LeaseLost) return { outcome: 'lost', claim: undefined }
        warn(`hub message: the ${action.rule} record for ${action.threadId} was not written, nothing sent: ${message(error)}`)
        return { outcome: 'failed', id, error, retryAt: 0 }
      },
      ...hooksOf(action, ctx, event, out),
    })
    if (result.outcome === 'store-down') warn(`hub message: ${action.rule} for ${action.threadId} not sent: ${result.detail}`)
    return outcomeOf(result)
  }

  /** The record an undelivered wake leaves: persist the recovery before dropping the wake, so a crash cannot strand its story. */
  async function undelivered(wake: WakeAction, wakeId: string, ctx: Context, out: MessagePass): Promise<void> {
    const known = ledgerOf(options.sources.ledger()).ledger.automation
    const existing = known.find((r) => r.rule === 'settle-undelivered' && r.threadId === wake.threadId && r.key === wakeId)
    const wakeRecord = known.find((r) => r.commandId === wakeId)
    if (existing !== undefined) {
      await mark(wakeId, 'dropped', wakeRecord)
      return
    }
    const action: MessageAction = { rule: 'settle-undelivered', threadId: wake.threadId, subject: undeliveredSubject(wake, ctx.prs) }
    const record: Rec = { threadId: wake.threadId, rule: 'settle-undelivered', key: null, value: null }
    let abandoned = false
    const result = await startDelivery(delivery, {
      effect: effectOf(action, record),
      afterClaim: async () => {
        if (await options.holds()) return null
        abandoned = true
        return LEASE_LOST
      },
      create: () => ({ id: newId(), record: { ...record, key: wakeId, messageId: null }, payload: { action } }),
      // The wake is dropped once the recovery's record exists.
      afterRecord: async () => {
        await mark(wakeId, 'dropped', wakeRecord)
        out.undelivered.push(wake.threadId)
      },
      ...hooksOf(action, ctx, undefined, out),
    })
    if (result.outcome === 'held') await mark(wakeId, 'dropped', wakeRecord)
    else if ((result.outcome === 'failed' || result.outcome === 'lost') && !abandoned) retrySoon(backoffUntil(options.now(), 1))
  }

  /**
   * docketship#2257: the stale-checks recovery wake (`recoverStaleChecks`, `stale-checks-recovery.ts`) is a message-class effect, so it sends here: the story budget first, then the claim, the record and the send
   * of the bridge's `sendAfterRecord`. The record is `wake` with key `checks:<head>`. A lease that lapses answers `lost`; a spent budget answers `spent` with its detail.
   */
  async function recoveryWake(action: WakeAction, event: string, value: string): Promise<{ outcome: Outcome | 'spent'; detail?: string }> {
    try {
      if (closed || !(await options.holds())) return { outcome: 'lost' }
      const c = await current(new Set([action.subject]))
      const ctx = contextOf(c)
      const spent = await budgetRefusal(action, ctx.prs)
      if (spent !== null) return { outcome: 'spent', detail: spent }
      const outcome = await send(action, event, { threadId: action.threadId, rule: 'wake', key: `checks:${action.recoveryHead ?? ''}`, value }, true, ctx, { sent: [], undelivered: [] })
      return { outcome }
    } catch (error) {
      if (error instanceof LeaseLost) return { outcome: 'lost' }
      throw error
    }
  }

  /** As the bridge's `runStillGoing`: a /goal found while the run is still going waits for it to end. */
  const runStillGoing = (c: Current, subject: string): boolean => {
    const state = actionRowOf(c.rowOf, subject)?.state
    return state?.kind === 'busy' && (state.work.kind === 'working' || state.work.kind === 'starting')
  }

  /** One due action, as the bridge's `perform`. */
  async function perform(action: MessageAction, c: Current, out: MessagePass): Promise<void> {
    const ctx = contextOf(c)
    switch (action.rule) {
      case 'goal': {
        if (runStillGoing(c, action.subject)) return
        if ((await budgetRefusal(action, ctx.prs)) !== null) return
        await send(action, undefined, { threadId: action.threadId, rule: 'goal', key: action.messageId, value: null }, true, ctx, out)
        return
      }
      case 'nudge': {
        if (action.closedRef !== undefined && !(await refClosed(action.closedRef))) return
        if ((await budgetRefusal(action, ctx.prs)) !== null) return
        // #881: a story parked on GitHub is answered, not nudged.
        const issue = c.d.github.issues.find((i) => i.key === action.subject && i.kind === 'story' && i.state === 'open')
        if (issue !== undefined && parkedDecision(issue) !== undefined) return
        await send(action, undefined, { threadId: action.threadId, rule: 'nudge', key: action.messageId ?? null, value: action.fingerprint ?? null }, true, ctx, out)
        return
      }
      case 'wake': {
        const snap = prOf(ctx.prs, action.pr)
        const key = snap?.key ?? null
        const before = key === null ? null : newestWakeValue(c.d.ledger.automation, action.threadId, key)
        // #1367: a re-run of one job on an unchanged head goes pending and back to the same result; the thread has nothing new to read.
        const sentBefore = key === null ? null : newestSentWakeValue(c.d.ledger.automation, action.threadId, key)
        const event = before === null || sentBefore === action.value ? null : wakeEvent(before, action.value)
        const record: Rec = { threadId: action.threadId, rule: 'wake', key, value: action.value }
        // A PR first seen, or a change that is not an event, only moves the recorded values on; nothing is sent.
        if (event === null) {
          try {
            await put(newId(), { ...record, rule: 'wake-observation', at: options.now().toISOString(), messageId: null, status: 'sent' })
          } catch (error) {
            if (error instanceof LeaseLost) throw error
            warn(`hub message: the wake observation for ${action.threadId} was not written: ${message(error)}`)
          }
          return
        }
        if ((await budgetRefusal(action, ctx.prs)) !== null) return
        const thread = c.d.threads.find((t) => t.threadId === action.threadId)
        const messageId = thread === undefined ? undefined : newestAssistantMessage(thread, false)?.id
        const secured: WakeAction = { ...action, ...(messageId === undefined ? {} : { sourceMessageId: messageId }), ...(snap?.headSha == null ? {} : { wakeHead: snap.headSha }) }
        await send(secured, event, record, true, ctx, out)
        return
      }
      case 'stop-wakes': {
        const what = `${action.pr.repo}#${action.pr.number}`
        const failureKey = `${what.toLowerCase()}@${action.messageId ?? ''}`
        const failures = c.d.ledger.automation.filter((r) => r.threadId === action.threadId && r.rule === 'stop-wakes' && r.key === failureKey && r.value === 'pr-read-failed')
        const previous = failures.at(-1)
        const wait = previous === undefined ? 0 : Date.parse(previous.at) + prReadBackoffMs(failures.length - 1) - options.now().getTime()
        if (wait > 0) {
          retrySoon(options.now().getTime() + wait)
          return
        }
        const note = async (value: string, key: string): Promise<void> => {
          try {
            await put(newId(), { threadId: action.threadId, rule: 'stop-wakes', key, value, at: options.now().toISOString(), messageId: null, status: 'sent' })
          } catch (error) {
            if (error instanceof LeaseLost) throw error
            warn(`hub message: the stop-wakes record for ${action.threadId} was not written: ${message(error)}`)
          }
        }
        let state: 'OPEN' | 'MERGED' | 'CLOSED'
        try {
          if (options.prState === undefined) throw new Error('the hub reads no PR state')
          state = await options.prState({ repo: action.pr.repo, number: action.pr.number })
        } catch (error) {
          warn(`hub message: PR state read failed for ${what} (${action.threadId}): ${message(error)}`)
          // #1336: GitHub answers "Could not resolve to a PullRequest" for a number that is an issue; that never changes, so the rule stops reading it.
          if (/Could not resolve to a PullRequest/.test(message(error))) await note('not-a-pr', what.toLowerCase())
          else {
            await note('pr-read-failed', failureKey)
            retrySoon(options.now().getTime() + prReadBackoffMs(failures.length))
          }
          return
        }
        if (state === 'OPEN') return
        await send(action, undefined, { threadId: action.threadId, rule: 'stop-wakes', key: `${action.pr.repo.toLowerCase()}#${action.pr.number}`, value: null }, false, ctx, out)
        return
      }
      case 'settle-hand':
        await send(action, undefined, { threadId: action.threadId, rule: 'settle-hand', key: null, value: null }, false, ctx, out)
        return
      case 'settle-undelivered':
        // Born in a wake's failure path, never found by `due()`.
        return
    }
  }

  /**
   * The hub's own pending records (a failed send, a crash between the record and the command, or a lease lost between them), as the bridge's `retryPending` and `resend`: a send waits out its backoff;
   * a wake past the attempt limit or `WAKE_TIMEOUT_MS` is settled as undelivered unless T3 holds its message; any other record spent after the attempt limit is dropped (a spent record stays spent, because `due()` counts
   * a record of any status), except settle-undelivered, which keeps retrying; a record no longer due is dropped. A resend goes out only while the record's claim is still the hub's.
   */
  async function resendPending(c: Current, out: MessagePass): Promise<void> {
    retryAt = null
    // docketship#2633: a writer that keeps the pending index lists only the records still pending; this runner's own newest records lie over them.
    const records = options.automation.pending === undefined ? c.d.ledger.automation : [...(await options.automation.pending()).filter((r) => !own.has(r.commandId ?? '')), ...[...own].filter(([, r]) => r.status === 'pending').map(([id, r]) => ({ ...r, commandId: id }))]
    for (const record of records) {
      if (closed) return
      const id = record.commandId
      const action = record.payload?.action
      if (id === undefined || !id.startsWith(HUB_ID) || record.status !== 'pending' || action === undefined || !isMessageAction(action)) continue
      const what = `${action.rule} for ${action.threadId}`
      const attempts = record.attempts ?? 1
      const ctx = contextOf(c)
      if (action.rule === 'wake' && c.d.ledger.automation.some((r) => r.rule === 'settle-undelivered' && r.threadId === record.threadId && r.key === id)) {
        await mark(id, 'dropped', record).catch((error: unknown) => warn(`hub message: the wake record of ${record.threadId} was not dropped: ${message(error)}`))
        continue
      }
      if (action.rule === 'wake' && (isSpent(attempts) || options.now().getTime() - Date.parse(record.at) >= WAKE_TIMEOUT_MS)) {
        try {
          if (record.messageId != null && (await inputs.wakeReceipt(action.threadId, record.messageId)) === record.messageId) await mark(id, 'sent', record)
          else await undelivered(action, id, ctx, out)
        } catch (error) {
          warn(`hub message: wake receipt read failed for ${action.threadId}: ${message(error)}`)
          retrySoon(options.now().getTime() + 60_000)
        }
        continue
      }
      const event = record.payload?.event
      const dropFailed = (m: string): string => `hub message: the ${what} record was not dropped: ${m}`
      const result = await resendDelivery(delivery, record, id, {
        exempt: action.rule === 'settle-undelivered',
        // A wake whose resend repeats the last error is settled as undelivered below, so the recovery is written before the wake is dropped.
        repeatDrop: action.rule !== 'wake',
        // A spent record stays spent, because `due()` counts a record of any status.
        spent: (limit) => ({ warn: `hub message: ${what} dropped after ${limit} failed sends`, failed: (m) => `hub message: the spent ${what} record was not dropped: ${m}` }),
        effect: effectOf(action, record),
        before: async () => {
          if ((action.rule === 'wake' || action.rule === 'nudge' || action.rule === 'goal') && record.messageId != null) {
            try {
              if ((await inputs.wakeReceipt(action.threadId, record.messageId)) === record.messageId) {
                await mark(id, 'sent', record)
                return 'skip'
              }
            } catch (error) {
              warn(`hub message: ${action.rule} receipt read failed for ${action.threadId}: ${message(error)}`)
            }
          }
          if (action.rule === 'goal' && runStillGoing(c, action.subject)) return 'skip'
          if (needsLaunch(action) && !launchedThreadIds(c.d.ledger).has(action.threadId)) return { drop: { reason: 'not-launched-by-docketship', failed: dropFailed } }
          if (action.rule === 'goal' || action.rule === 'nudge' || action.rule === 'wake') {
            const spent = await budgetRefusal(action, ctx.prs)
            if (spent !== null) return 'skip'
          }
          if (isHandAction(action) && c.guard(action.threadId) !== null) {
            retrySoon(options.now().getTime() + 5 * 60_000)
            return 'skip'
          }
          return 'go'
        },
        // As the bridge's `fenceResend`: a held claim is confirmed with the attempt number; a record with none claims now.
        fence: (status, source) =>
          status === 'store-down' ? 'skip' : { drop: { reason: 'claim-lapsed', ...(source === 'confirm' ? { warn: `hub message: resend of ${what} dropped, its claim lapsed or another process holds it` } : {}), failed: dropFailed } },
        after: async () =>
          action.rule !== 'settle-undelivered' && !(await stillDue(action, id))
            ? { drop: { reason: 'no-longer-due', warn: `hub message: ${what} dropped, no longer due on the newest state`, failed: (m) => `hub message: the stale ${what} record was not dropped: ${m}` } }
            : 'go',
        payload: (claim) => ({ action, ...(event === undefined ? {} : { event }), ...(claim === undefined ? {} : { claim }) }),
        ...hooksOf(action, ctx, event, out),
      })
      if (result.outcome === 'wait') retrySoon(result.readyAt)
      else if (result.outcome === 'stop') return
      else if (result.outcome === 'failed') {
        warn(`hub message: resend of ${what} failed; it stays pending`)
        if (action.rule === 'wake' && !isMachineOffline(result.error) && (isSpent(attempts + 1) || repeatsLastError(record, result.error))) await undelivered(action, id, ctx, out)
      }
    }
  }

  /** One pass: resend the hub's pending records, then send each due action. With the lease not held it reads nothing and sends nothing. */
  async function pass(): Promise<MessagePass> {
    const out: MessagePass = { sent: [], undelivered: [] }
    if (running) return out
    if (!(await options.holds())) {
      // A pass that did nothing must not count as the last look at these inputs, or a lease taken later waits for the sources to change.
      lastVersion = null
      return out
    }
    await options.claims?.retryReleases?.()
    running = true
    memo = null
    try {
      // The feed is drained only by a pass that holds the lease, so a subject taken here is evaluated here; a pass that fails keeps them for the next one.
      const batch = await options.sources.rowFeed.take(FEED_CONSUMER)
      working = new Set([...batch.subjects, ...carry])
      carry = new Set(working)
      const first = await current(working)
      await resendPending(first, out)
      const c = out.sent.length === 0 && out.undelivered.length === 0 ? first : await current(working)
      const seen = new Set(out.sent.map((s) => s.threadId))
      const owed = new Set<SubjectKey>()
      for (const action of c.actions) {
        if (closed) break
        if (seen.has(action.threadId)) continue
        seen.add(action.threadId)
        owed.add(action.subject)
        if (!(await options.holds())) break
        await perform(action, c, out)
      }
      carry = owed
      await options.afterWrite?.().catch((error: unknown) => warn(`hub message: the ledger was not re-read: ${message(error)}`))
    } catch (error) {
      // A lease lost mid-pass ends it quietly: whatever is pending is the next owner's.
      if (!(error instanceof LeaseLost)) throw error
    } finally {
      memo = null
      running = false
      lastPassAt = options.now().getTime()
    }
    return out
  }

  const guarded = async (): Promise<void> => {
    try {
      await pass()
    } catch (error) {
      warn(`hub message: a pass failed: ${message(error)}`)
    }
  }
  const schedule = (): void => {
    if (closed || timer !== null) return
    timer = setTimeout(() => {
      timer = null
      const version = options.sources.version?.() ?? null
      const retryDue = retryAt !== null && options.now().getTime() >= retryAt
      const stale = options.now().getTime() - lastPassAt >= TICK_MS
      const run = version === null || version !== lastVersion || retryDue || stale ? guarded().then(() => { lastVersion = version }) : Promise.resolve()
      void run.then(schedule)
    }, SETTLE_DELAY_MS)
    timer.unref()
  }

  return {
    pass,
    recoveryWake,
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
