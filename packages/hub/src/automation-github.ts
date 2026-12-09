// docketship#2257 (reqts/hub-automation.md, story 5): the hub runs the GitHub class while it holds `automation:owner:github`.
// The rules are the bridge's own: `due()` picks auto-merge, close-claimed, settle-untyped and settle-stalled; the merge, close and marker steps are packages/hub/src/automation/github-effects.ts, which the
// bridge's `perform` also calls; the marker, label and epic-id syncs and the shared checks are the bridge's `createMarkerSync`, `createLabelSync`, `createEpicIdSync` and `reconcileSharedChecks`.
// Inputs are the hub's: threads from the agent link, the mirror's issues and PRs (with their graphs), the merged ledger, policy. Writes run on the hub machine's `gh` login.
// docketship#2633 (reqts/hub-event-derive.md, rule 5): the runner derives no row. Each pass takes the subjects its row feed names, adds the subjects it still owes work on (`carry`) and its standing set (the `auto` PR rows
// the merge lane ranks, and the stories and epics that read ready to close), widens them to the live threads' subjects, and runs `due()` over those rows alone.
// Every `gh` write passes the lease gate, which asks `holds()` immediately before the call; the settle command asks it immediately before the send. A class effect writes the same `automation` records
// the bridge writes (a settle's pending record carries the bridge's `payload.action`), and takes the bridge's `effect:` claim, so a bridge and a restarted hub never repeat one.
import { createLoopStarter, type StartLoop } from './jittered-loop.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { MergeRefusedError, createMerger, type MergeLanding } from '../../../src/github-writes/merge-pr.ts'
import type { PreMerge } from '../../../src/github-writes/pre-merge.ts'
import { closeIssue } from '../../../src/github-writes/issue-actions.ts'
import { createEpicIdSync } from '../../../src/github-writes/epic-id-sync.ts'
import { createLabelSync } from '../../../src/github-writes/label-sync.ts'
import { createMarkerSync } from '../../../src/github-writes/marker-sync.ts'
import { due as dueCore } from '../../../src/core/automation.ts'
import { buildLedgerFacts, LedgerFactsMemo, overlayFacts, type LedgerFacts } from '../../../src/core/ledger-facts.ts'
import { currentOwner } from '../../../src/core/owner.ts'
import { approvalWaitSubjects } from '../../../src/core/approval-nudge.ts'
import { reviewerWaitSubjects } from '../../../src/core/reviewer-nudge.ts'
import { closeSupersededPr } from './automation/close-superseded.ts'
import { type AutomationAction, type AutomationRecord, type GithubSnapshot, type LedgerSnapshot, type PolicySnapshot, type Row, type SubjectKey, type ThreadFacts } from '../../../src/core/model.ts'
import type { PolicyValues } from '../../../src/policy/keys.ts'
import type { Graph } from '../../../src/producer/issue-graph/schema.ts'
import { reconcileSharedChecks } from './github-read/shared-checks.ts'
import { approvalNudgeThenRecord, closeEpicThenRecord, closeSupersededThenRecord, closeThenRecord, epicCloseComment, mergeThenRecord, reviewerNudgeThenRecord, writeStalledReviewMarker, writeUntypedReviewMarker, type GithubEffectDeps, type MergePerformed, type Performed } from './automation/github-effects.ts'
import { sameAction, staleRecoveryRunner } from '../../../src/core/message-rules.ts'
import { createMergeBatch, type BatchCheckRunner } from './merge-batch.ts'
import type { BatchCheckProgress } from './batch-check-progress.ts'
import type { RowDeadlines } from './row-deadlines.ts'
import { restartExternalWaits } from './automation/perform.ts'
import type { SharedReviewed } from '../../../src/state/shared-reviewed.ts'
import type { EffectClaims } from '../../../src/state/effect-claims.ts'
import { automationClassOf } from '../../core/src/automation-owner.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import { storyNumberOfBranch } from '../../../src/core/story-branch.ts'
import { closingIssuesFromBody } from '../../../src/github-mirror/closing-keywords.ts'
import { isPinRefusal, resendDelivery, startDelivery, type Delivery, type DeliveryDeps, type SendHooks } from './automation-delivery.ts'
import { scopedDueInput, type ScopedDue } from './automation-scope.ts'
import type { RowFeed } from './row-feed.ts'
import type { ThreadsPort } from './agent-link.ts'
import type { HeldThread } from './thread-store.ts'
import type { ReadTarget } from './github.ts'
import { createMergerGh } from './row-github-verbs.ts'
import { threadFactsOf } from './rows-service.ts'
import type { AutomationWriter } from './row-thread-verbs.ts'

/** The bridge's refresh delay is 5 s; the shared checks and syncs it runs on each refresh run here once a minute. */
const PASS_MS = 60_000
const GH_TIMEOUT_MS = 30_000
/** The feed consumer name of this runner: its own pending set, so the runners of one hub each see every changed subject. */
const FEED_CONSUMER = 'github'

class LeaseLost extends Error {
  constructor() {
    super('the hub no longer holds the github lease')
  }
}

/** What `recoverStaleChecks` reads: the derived rows, the mirror, the ledger and the actions this pass found (the bridge's `recoverStaleChecks(s, ctx, actions)`). */
export interface StaleChecksInput {
  rows: readonly Row[]
  github: GithubSnapshot
  ledger: LedgerSnapshot
  actions: readonly AutomationAction[]
  /** docketship#4563: each repo's resolved policy, keyed `owner/repo` lowercase; the recovery reads a PR's checks through the repo's `checks` tiers. */
  policy?: PolicySnapshot
}

/**
 * The inputs the bridge supplies to the GitHub class that the hub has no source for yet. While the bridge skips the class (the hub holds the lease), nothing else runs these, so the hub takes the lease
 * only when every one is wired: each is a function the hub's caller provides, never a stand-in.
 */
export interface GithubInputs {
  /** The threads with a pending runtime request (the hand guard of settle-untyped and settle-stalled fails closed without them). */
  pendingRequests?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>
  /** True for a repo whose registry entry sets `write_epic_ids`. */
  writableEpicIds?: (repo: string) => boolean
  /** Epic issue number to prefix from the repo's docs/goals; undefined for a repo with none. */
  knownEpics?: (repo: string) => ReadonlyMap<number, string> | undefined
  /** Writes the post-merge intent record after an auto-merge lands (`postMergeTrigger`). */
  postMergeTrigger?: (action: Extract<AutomationAction, { rule: 'auto-merge' }>) => Promise<void>
  /** The bridge's `recoverStaleChecks`: a fresh PR read repairs old checks waits. */
  recoverStaleChecks?: (input: StaleChecksInput) => Promise<void>
}

const REQUIRED_INPUTS = ['pendingRequests', 'writableEpicIds', 'knownEpics', 'postMergeTrigger', 'recoverStaleChecks'] as const

/** The inputs of the list above that `inputs` leaves unwired; empty means the runner may run. */
export const missingGithubInputs = (inputs: GithubInputs | undefined): string[] => REQUIRED_INPUTS.filter((name) => inputs?.[name] === undefined)

export interface GithubRunnerOptions {
  /** docketship#5381: `tokenWriteGh` over `gh`. The lane's story close and the epic-id sync name their repo and run on it, so they post as the App. Absent: they run on `gh`. */
  writeGh?: Pick<GitHubPort, 'run'>
  /** docketship#4702: the shared `autostart:repos` allowlist, which the done-check pick reads too: the lane waits for a head's done-check in the repos that get one. Absent: each repo's policy says. */
  autostartRepos?: () => readonly string[] | null
  /** #2584 P5: arms the repeating wake (random phase, jitter on each period). Default: real timers. A test passes a fake clock's starter. */
  startLoop?: StartLoop
  /** docketship#2337: the journal's hook for each delivery attempt and drop (`journal-writers.ts`). Absent: none is written. */
  journal?: DeliveryDeps['journal']
  /** docketship#2633: the rules read the rows of the subjects `rowFeed` names, the subjects this runner still owes work on, its standing set and the live threads' subjects; the runner derives no row. */
  rowFeed: RowFeed
  /** docketship#4084 (reqts/merge-batch.md): the merge batch's deadlines, one per open batch. A repo that sets `merge_batch` and `checks.batch` then lands its due PRs in tested batches. Absent: the lane merges one PR at a time. */
  batch?: { deadlines: RowDeadlines; /** docketship#4685: the local runner of `checks.batch` (`src/launch/batch-check.ts`), for a repo whose names it runs. Absent: the repo's own CI reports them. */ checkRunner?: BatchCheckRunner; /** docketship#4086: the lane card's read of each candidate's checks. */ progress?: BatchCheckProgress }
  /** docketship#5009: files or comments the `self-heal` story for a `heal:batch-failed` or `heal:batch-tree-mismatch` record the merge batch just wrote (`HubHeal.escalate`). Absent: no story. */
  escalate?: (repair: import('../../../src/core/heal.ts').HealRepair) => Promise<void>
  /** docketship#4545: each `auto-merge` GitHub refused as retryable (the claim is freed and no record is written); the merge-stalled check reads it as the lane retrying. Absent: none is reported. */
  onMergeRefused?: (subject: SubjectKey, headSha: string, reason: string) => void
  /** reqts/queue-merge-landing.md: the hooks that record a queued merge and bracket a direct one. Absent: neither. */
  landing?: MergeLanding
  /** docketship#4566: the repo's `pre_merge` command, run before each merge the lane makes. Absent: the lane merges as before. */
  preMerge?: PreMerge
  /** Called with the subjects each evaluation read (the changed ones, the carried and standing ones, and the subjects that share a thread with them). Tests count them. */
  onEvaluate?: (subjects: ReadonlySet<SubjectKey>) => void
  /** The agent link: `list` for the thread facts, `command` for the settle. */
  threads: Pick<ThreadsPort, 'list' | 'command'>
  /** The mirror's snapshot and the issue graphs behind it (`readGithubSnapshot`). */
  github(): Promise<{ github: GithubSnapshot; graphs: ReadonlyArray<{ repo: string; graph: Graph }> }> | { github: GithubSnapshot; graphs: ReadonlyArray<{ repo: string; graph: Graph }> }
  /** The merged shared ledger (the bridges' records and the hub's own). */
  ledger(): LedgerSnapshot
  policy(): PolicySnapshot
  /** The shared `automation` set's writer. */
  automation: AutomationWriter
  /** The bridge's effect claims over the shared store; null: none are taken. */
  claims: EffectClaims | null
  /** True while the store still names this hub the owner of the github class (`HubOwnerLeases.holds('github')`). */
  holds(): Promise<boolean>
  /** The hub machine's `gh` login. */
  gh: Pick<GitHubPort, 'run'>
  /** `gh` on the App installation token; the merger's and the syncs' reads run on it. */
  readGh?: Pick<GitHubPort, 'run'> | undefined
  reviewed: Pick<SharedReviewed, 'get' | 'has' | 'mark'>
  repoFile(repo: string): Promise<PolicyValues | null>
  /** The reads after a write, so the mirror shows it (`HubGithub.readBack`). */
  readBack(repo: string, targets: readonly ReadTarget[]): Promise<{ failed: string[] }>
  /** Moves the mirror after a write the shared checks made (`HubGithub.refreshRepo`). Default: nothing. */
  changed?: (repo: string) => void
  /** The inputs the bridge has and the hub does not yet: see {@link GithubInputs}. Every one must be wired for the class to run (`missingGithubInputs`). */
  inputs: GithubInputs
  /** Whether the agent holding the thread names `kind` in its hello's `commands`. A settle sends `stop-wakes` only when it does. Absent: not sent. */
  serves?: (threadId: string, kind: 'stop-wakes') => Promise<boolean>
  /** True while the store names this hub the message class's owner. The stale-checks recovery runs only while both this and `holds` are true. */
  holdsMessage?: () => Promise<boolean>
  /** docketship#2610: called after the hub closed a story (`close-claimed`), so `closed-with-open-pr` can reopen it when an open PR closes it. A throw is logged and never fails the close. */
  onStoryClosed?: (story: { repo: string; number: number }) => Promise<void>
  /** docketship#2610: called after each pass with the `auto` PR rows (its standing set), so `merge-stalled` registers a deadline for each and cancels the deadline of one that stopped reading auto. A throw is logged and never fails the pass. */
  onRows?: (rows: readonly Row[]) => void
  /** Test seam: which automation is due. Default: the core's `due`. */
  due?: typeof dueCore
  now: () => Date
  newId: () => string
  warn: (message: string) => void
  log?: (message: string) => void
}

type StalledAction = Extract<AutomationAction, { rule: 'settle-stalled' }>
type SettleAction = { rule: 'settle-untyped'; threadId: string; subject: string } | StalledAction
const isSettle = (action: AutomationAction): action is SettleAction => action.rule === 'settle-untyped' || action.rule === 'settle-stalled'

/**
 * Whether the runner reads this row every pass although nothing named it: an `auto` PR row (the merge lane ranks every standing candidate of a repo, and a clock opens its merge window with no row change),
 * and a story or epic that reads ready to close with `autoClose` (a close waits on nothing but the runner). A row that stops matching leaves the set when the feed next names its subject.
 */
export function isStandingRow(row: Row | undefined): boolean {
  if (row === undefined) return false
  const facts = row.state.facts
  if (row.kind === 'pr') return facts.kind === 'auto'
  if (row.kind === 'story') return facts.kind === 'needs-owner' && facts.need === 'done-claimed' && facts.autoClose === true
  if (row.kind === 'epic') return facts.kind === 'needs-owner' && facts.need === 'verify' && facts.autoClose === true
  return false
}

const storyIssue = (github: GithubSnapshot, subject: string) => github.issues.find((i) => i.key === subject && i.kind === 'story' && i.state === 'open')

export function createGithubRunner(options: GithubRunnerOptions) {
  const { threads, automation, now, newId, warn } = options
  const log = options.log ?? (() => undefined)
  /** Records this process wrote, so a rule is not offered again before the ledger poll shows its record. */
  const local: AutomationRecord[] = []
  let lapsed = false
  let stopLoop: (() => void) | null = null
  let passing = false
  let latest: { github: GithubSnapshot; graphs: Graph[] } = { github: { issues: [], prs: [], envs: [], problem: null }, graphs: [] }
  const rowOf = options.rowFeed.rowOf
  /** Subjects with a github action due at the last pass: the next pass reads them again until a record (or a changed row) takes the action off. */
  let carry = new Set<SubjectKey>()
  /** Subjects whose row the lane or a close still waits on: `auto` PR rows, and stories and epics that read ready to close. A clock opens a merge window or releases a close with no row change, so they are read every pass. */
  const standing = new Set<SubjectKey>()

  /** Bumped each time `put` adds or replaces a record of `local`. */
  let localVersion = 0
  /**
   * docketship#4743: the shared ledger's records read once per list the source hands over, with `local` laid over them once per `put`, so a pass over an unchanged ledger copies and walks nothing.
   * A `local` record the shared list already holds forces one filtering walk, as the filter always did.
   */
  const factsMemo = new LedgerFactsMemo()
  let laid: { base: LedgerFacts; version: number; facts: LedgerFacts } | null = null
  /** The facts behind each merged list `ledgerNow` returned, so `dueIn` indexes the list it is handed without walking it. */
  const factsOfList = new WeakMap<readonly AutomationRecord[], LedgerFacts>()
  const factsNow = (shared: LedgerSnapshot): LedgerFacts => {
    const base = factsMemo.of(shared.automation)
    if (laid !== null && laid.base === base && laid.version === localVersion) return laid.facts
    const mine = new Set(local.flatMap((r) => (r.commandId === undefined ? [] : [r.commandId])))
    const hits = [...mine].some((id) => base.hasCommandId(id))
    const facts = hits ? buildLedgerFacts([...base.records.filter((r) => r.commandId === undefined || !mine.has(r.commandId)), ...local]) : overlayFacts(base, local)
    laid = { base, version: localVersion, facts }
    factsOfList.set(facts.records, facts)
    return facts
  }
  const ledgerNow = (): LedgerSnapshot => {
    const shared = options.ledger()
    return { ...shared, automation: factsNow(shared).records }
  }

  /** A runner over `inner`, with the lease asked immediately before each call. */
  const leased = (inner: Pick<GitHubPort, 'run'>): Pick<GitHubPort, 'run'> => ({
    run: async (args, opts) => {
      if (!(await options.holds())) {
        lapsed = true
        throw new LeaseLost()
      }
      return inner.run(args, { timeoutMs: GH_TIMEOUT_MS, ...opts, cwd: undefined })
    },
  })
  /** The login runner. */
  const loginGh = leased(options.gh)
  const writeGh = options.writeGh === undefined ? undefined : leased(options.writeGh)
  const mergerGh = createMergerGh({ loginGh, readGh: options.readGh, log: options.log })

  const touched = new Map<string, { repo: string; target: ReadTarget }>()
  const touch = (repo: string, target: ReadTarget): void => void touched.set(`${repo.toLowerCase()} ${target.kind}#${target.number}`, { repo, target })
  const readBack = async (): Promise<void> => {
    const byRepo = new Map<string, ReadTarget[]>()
    for (const { repo, target } of touched.values()) byRepo.set(repo, [...(byRepo.get(repo) ?? []), target])
    touched.clear()
    for (const [repo, targets] of byRepo) {
      const { failed } = await options.readBack(repo, targets)
      for (const line of failed) log(`github class: read-back failed, the mirror may not show the write yet: ${line}`)
    }
  }

  const merger = () =>
    createMerger({ gh: mergerGh, ...(writeGh === undefined ? {} : { writeGh }), reviewed: options.reviewed, readIssue: async (repo, number) => touch(repo, { kind: 'issue', number }), repoFile: (repo) => options.repoFile(repo), ...(options.landing === undefined ? {} : { landing: options.landing }), ...(options.preMerge === undefined ? {} : { preMerge: options.preMerge }) })

  /** Writes a record and keeps this process's copy in step, so a rule is not offered again before the ledger poll shows it. */
  const put = async (commandId: string, record: AutomationRecord): Promise<void> => {
    const kept: AutomationRecord = { ...record, commandId }
    const at = local.findIndex((r) => r.commandId === commandId)
    if (at >= 0) local[at] = kept
    else local.push(kept)
    localVersion += 1
    await automation.record(commandId, kept)
  }

  const write = async (record: AutomationRecord, commandId: string): Promise<void> => {
    // A record whose effect was cut off by a lapsed lease is not written: the rule must stay due for whoever owns the class next.
    if (lapsed) return
    await put(commandId, record)
  }

  const effectDeps: GithubEffectDeps = {
    claims: options.claims ?? undefined,
    merge: async (pr, headSha) => {
      let result: Awaited<ReturnType<ReturnType<typeof merger>['mergeAtHead']>>
      try {
        result = await merger().mergeAtHead(pr, headSha)
      } catch (error) {
        // A lease lost mid-merge is not a refusal of the sha: the record is skipped and the claim freed, so the next owner offers it again.
        if (error instanceof LeaseLost) throw new MergeRefusedError(error.message, { retryable: true })
        throw error
      }
      touch(pr.repo, { kind: 'pr', number: pr.number })
      return result
    },
    postMergeTrigger: options.inputs.postMergeTrigger,
    closeStory: async (subject) => {
      const match = /^story:([^/]+\/[^#]+)#(\d+)$/.exec(subject)
      if (match?.[1] === undefined || match[2] === undefined) throw new Error(`cannot close ${subject}: no single story`)
      // The snapshot can lag GitHub (a saturated hub applies a PR's opened delivery late), so the close asks GitHub for the repo's open PRs first and leaves a story
      // that one of them closes (by head branch or a closing keyword) open. #2695 closed at 21:54Z with PR #2732 open since 21:51Z. A failed read leaves the close as it was.
      const closer = await openPrClosing(options.readGh ?? options.gh, match[1], Number(match[2])).catch((error: unknown) => {
        warn(`github class: open-PR read before closing ${subject} failed: ${errorMessage(error)}`)
        return undefined
      })
      if (closer !== undefined) throw new Error(`open PR #${closer} closes ${subject}; it closes when that PR merges`)
      try {
        await closeIssue({ gh: loginGh }, { project: '', id: subject, url: `https://github.com/${match[1]}/issues/${match[2]}` }, 'done')
      } catch (error) {
        // A lease lost mid-close is a retryable refusal, so no failed-close record is written and the claim is freed.
        if (error instanceof LeaseLost) throw new MergeRefusedError(error.message, { retryable: true })
        throw error
      }
      touch(match[1], { kind: 'issue', number: Number(match[2]) })
      await options.onStoryClosed?.({ repo: match[1], number: Number(match[2]) }).catch((error: unknown) => warn(`github class: onStoryClosed for ${subject} failed: ${errorMessage(error)}`))
    },
    closeEpic: async (action) => {
      const match = /^epic:([^/]+\/[^#]+)#(\d+)$/.exec(action.subject)
      if (match?.[1] === undefined || match[2] === undefined) throw new Error(`cannot close ${action.subject}: no single epic`)
      try {
        await loginGh.run(['issue', 'close', match[2], '--repo', match[1], '--reason', action.reason, '--comment', epicCloseComment(action)])
      } catch (error) {
        // A lease lost mid-close is a retryable refusal, so no failed-close record is written and the claim is freed.
        if (error instanceof LeaseLost) throw new MergeRefusedError(error.message, { retryable: true })
        throw error
      }
      touch(match[1], { kind: 'issue', number: Number(match[2]) })
    },
    closeSuperseded: async (action) => {
      try {
        await closeSupersededPr({ read: loginGh, write: loginGh }, action)
      } catch (error) {
        // A lease lost before the close is a retryable refusal, so no failed-close record is written and the claim is freed.
        if (error instanceof LeaseLost) throw new MergeRefusedError(error.message, { retryable: true })
        throw error
      }
      touch(action.pr.repo, { kind: 'pr', number: action.pr.number })
    },
    commentOnPr: async (action) => {
      try {
        await loginGh.run(['pr', 'comment', String(action.pr.number), '--repo', action.pr.repo, '--body', action.text])
      } catch (error) {
        // A lease lost mid-post is a retryable refusal, so no failed-post record is written and the claim is freed.
        if (error instanceof LeaseLost) throw new MergeRefusedError(error.message, { retryable: true })
        throw error
      }
      touch(action.pr.repo, { kind: 'pr', number: action.pr.number })
    },
    commentOnTarget: async (action) => {
      const { kind, repo, number } = action.target
      try {
        await loginGh.run([kind, 'comment', String(number), '--repo', repo, '--body', action.text])
      } catch (error) {
        // A lease lost mid-post is a retryable refusal, so no failed-post record is written and the claim is freed.
        if (error instanceof LeaseLost) throw new MergeRefusedError(error.message, { retryable: true })
        throw error
      }
      touch(repo, { kind, number })
    },
    readLedger: ledgerNow,
    recordAutomation: write,
    newId,
    now,
    warn,
  }

  /** One landing step of a merge batch: the direct merge with its own claim and record, then the same refusal report and read-back as the lane's merge. */
  const mergeInBatch = async (action: Extract<AutomationAction, { rule: 'auto-merge' }>): Promise<MergePerformed> => {
    const result = await mergeThenRecord(effectDeps, action)
    if (result.refused !== undefined) options.onMergeRefused?.(action.subject, action.headSha, result.refused)
    log(`github class: batch ${action.rule} ${action.subject}: ${result.outcome} (${result.detail})`)
    await readBack()
    return result
  }
  const batchLane = options.batch === undefined ? null : createMergeBatch({
    deadlines: options.batch.deadlines,
    ...(options.batch.checkRunner === undefined ? {} : { checkRunner: options.batch.checkRunner }),
    ...(options.batch.progress === undefined ? {} : { progress: options.batch.progress }),
    gh: mergerGh,
    claims: options.claims,
    merge: mergeInBatch,
    records: () => ledgerNow().automation,
    record: (record, commandId) => write(record, commandId),
    ...(options.escalate === undefined ? {} : { escalate: options.escalate }),
    wake: () => wake(),
    now,
    newId,
    warn,
    log,
  })

  const effectOf = (action: SettleAction, key: string | null) => ({
    subject: action.subject,
    kind: 'settle' as const,
    instance: [action.threadId, action.rule, key ?? '', '', ''].join(':'),
  })

  const settleKey = (action: SettleAction): string | null => (action.rule === 'settle-stalled' ? `${action.messageId}:${action.ordinal}` : null)

  interface Fresh { held: HeldThread[]; github: GithubSnapshot; ledger: LedgerSnapshot; scope: ScopedDue }
  /** What a settle reads again right before it writes or sends: the thread list, the mirror and the ledger as they are now, and the rows of `subjects` (and the subjects that share a thread with them) from the feed. */
  async function fresh(subjects: ReadonlySet<SubjectKey>): Promise<Fresh> {
    const held = await threads.list()
    const facts: ThreadFacts[] = held.map(threadFactsOf)
    const read = await options.github()
    const ledger = ledgerNow()
    const scope = scopedDueInput({ at: now(), threads: facts, github: read.github, ledger }, subjects, rowOf, { live: true })
    options.onEvaluate?.(scope.subjects)
    return { held, github: read.github, ledger, scope }
  }

  const dueIn = (state: Fresh, ledger: LedgerSnapshot, excludeCommandId: string | null, mergeSkip: ReadonlySet<SubjectKey> | null = null): AutomationAction[] => {
    const held = factsOfList.get(ledger.automation) ?? buildLedgerFacts(ledger.automation)
    // A pending record's own copy is left out; when the ledger holds no record under that id there is nothing to leave out.
    const facts = excludeCommandId === null || !held.hasCommandId(excludeCommandId) ? held : buildLedgerFacts(held.records.filter((r) => r.commandId !== excludeCommandId))
    const automationRecords = facts.records
    return (options.due ?? dueCore)({
      ...state.scope.input,
      launches: [...ledger.launches, ...(ledger.foreign ?? [])],
      automation: automationRecords,
      automationIndex: facts,
      policy: options.policy(),
      autostartRepos: options.autostartRepos?.() ?? null,
      ...(mergeSkip === null || mergeSkip.size === 0 ? {} : { mergeSkip }),
      now: now(),
    })
  }

  /**
   * The bridge's `stillDue` for a settle: the thread is held, current (its agent connected), free of a pending runtime request and a bound scheduled task, and `due()` on a fresh read still offers
   * the same action. `excludeCommandId` leaves a pending record's own copy out, so it does not hide the action it stands for.
   */
  async function stillDue(action: SettleAction, excludeCommandId: string | null): Promise<{ ok: true; github: GithubSnapshot; thread: HeldThread } | { ok: false; why: string }> {
    const pending = await options.inputs.pendingRequests?.()
    if (pending === undefined) return { ok: false, why: 'the hub has no source for pending runtime requests' }
    // The rows come from the feed, so bring them current before the last check; the thread list and mirror are read as of the same moment.
    await options.rowFeed.settle()
    const state = await fresh(new Set([action.subject]))
    const thread = state.held.find((t) => t.threadId === action.threadId)
    if (thread === undefined) return { ok: false, why: 'the thread is not held' }
    if (thread.stale) return { ok: false, why: 'the thread is stale: its agent is not connected' }
    if (pending.has(action.threadId) || thread.scheduledTasks === undefined || thread.scheduledTasks.length > 0) return { ok: false, why: 'a runtime request is pending or a scheduled task is bound to the thread' }
    if (!dueIn(state, state.ledger, excludeCommandId).some((candidate) => sameAction(candidate, action))) return { ok: false, why: 'no longer due on the newest state' }
    return { ok: true, github: state.github, thread }
  }

  /**
   * The cleanup after a settle went out: delete the thread's scheduled check-backs and stop its PR watches (`stopWakeSources`). Sent only to an agent that serves `stop-wakes`. It is not gated by `holds()`:
   * the settle is out, and the next owner would not know the thread still needs it. A failure is a note and never undoes the settle.
   */
  async function stopWakes(threadId: string): Promise<string | null> {
    try {
      if (options.serves === undefined || !(await options.serves(threadId, 'stop-wakes'))) {
        warn(`github class: stop-wakes not sent for ${threadId}: the agent does not serve it`)
        return 'stop-wakes not sent: the agent does not serve it'
      }
      const reply = await threads.command(threadId, 'stop-wakes')
      return (reply.notes ?? []).join('; ') || null
    } catch (error) {
      warn(`github class: stop-wakes for ${threadId} failed: ${errorMessage(error)}`)
      return `stop-wakes failed: ${errorMessage(error)}`
    }
  }

  const delivery: DeliveryDeps = {
    claims: options.claims,
    journal: options.journal,
    holds: options.holds,
    now,
    put,
    mark: (commandId, status, record) => put(commandId, { ...record, status }),
    warn,
  }

  /** The settle command for a record, then the cleanup. A failed send leaves the record pending for the next pass; `cleanup` receives the note the cleanup left. */
  const settleHooks = (action: SettleAction, cleanup: (note: string | null) => void): SendHooks<unknown> => ({
    send: () => threads.command(action.threadId, 'settle', undefined, undefined, undefined, undefined, action.rule),
    refusal: (error) => (isPinRefusal(error) ? `github class: ${action.rule} settle of thread ${action.threadId} dropped: the agent refused it (${errorMessage(error)})` : null),
    onFailure: (error) => warn(`github class: ${action.rule} settle of thread ${action.threadId} failed: ${errorMessage(error)}`),
    afterSent: async () => cleanup(await stopWakes(action.threadId)),
  })

  /** What a settle's delivery did, as the step's outcome. */
  const performedOf = (action: SettleAction, result: Delivery<unknown>, cleanup: string | null): Performed => {
    switch (result.outcome) {
      case 'sent':
        return { outcome: 'sent', detail: `thread.settle (${action.rule})${cleanup === null ? '' : `; ${cleanup}`}` }
      case 'failed':
        return { outcome: 'failed', detail: `thread.settle (${action.rule}): ${errorMessage(result.error)}` }
      case 'held':
        return { outcome: 'skipped', detail: result.detail }
      case 'store-down':
        return { outcome: 'failed', detail: `${result.detail}; nothing sent` }
      case 'skipped':
        return { outcome: 'skipped', detail: result.detail }
      case 'lost':
        return { outcome: 'skipped', detail: 'the hub lost the github lease before the settle' }
      case 'dropped':
        return { outcome: 'skipped', detail: `thread.settle (${action.rule}) refused by the agent; the record is dropped` }
    }
  }

  /** The marker step, then the settle command, for settle-untyped and settle-stalled. */
  async function settle(action: SettleAction): Promise<Performed> {
    const key = settleKey(action)
    const first = await stillDue(action, null)
    if (!first.ok) return { outcome: 'skipped', detail: first.why }
    const isStory = action.subject.startsWith('story:')
    const issue = isStory ? storyIssue(first.github, action.subject) : undefined
    if (isStory && issue === undefined) return { outcome: 'skipped', detail: 'story is no longer open' }
    const io = { gh: mergerGh, warn, stillDue: async () => (await options.holds()) && (await stillDue(action, null)).ok }
    if (issue !== undefined) {
      const ended = action.rule === 'settle-untyped' ? await writeUntypedReviewMarker(io, issue) : await writeStalledReviewMarker(io, issue, threadFactsOf(first.thread), action.threadId)
      touch(issue.repo, { kind: 'issue', number: issue.number })
      if (ended !== null) return ended
    }
    let cleanup: string | null = null
    const result = await startDelivery(delivery, {
      effect: effectOf(action, key),
      // The send needs the thread still current after the marker write and the claim.
      afterClaim: async () => {
        const again = await stillDue(action, null)
        if (!again.ok) return again.why
        return (await options.holds()) ? null : 'the hub lost the github lease before the settle'
      },
      create: () => ({ id: newId(), record: { threadId: action.threadId, rule: action.rule, key, value: null, messageId: null }, payload: { action } }),
      ...settleHooks(action, (note) => {
        cleanup = note
      }),
    })
    // A lease that lapsed before the send leaves no pending record behind to resend: the claim is freed, so the next owner offers the rule again.
    if (result.outcome === 'lost' && result.claim !== undefined) await options.claims?.release(result.claim)
    return performedOf(action, result, cleanup)
  }

  /** Sends again each settle record a bridge or an earlier pass left `pending`, on the bridge's backoff, dropping it once it is spent or no longer due (`retryPending`, `resend`). */
  async function retryPending(): Promise<void> {
    // docketship#2633: a writer that keeps the pending index lists only the records still pending; this process's own newest records lie over them.
    const mine = new Set(local.flatMap((r) => (r.commandId === undefined ? [] : [r.commandId])))
    const records = automation.pending === undefined ? ledgerNow().automation : [...(await automation.pending()).filter((r) => r.commandId === undefined || !mine.has(r.commandId)), ...local.filter((r) => r.status === 'pending')]
    for (const record of records) {
      const action = record.payload?.action
      if (record.status !== 'pending' || record.commandId === undefined || action === undefined || !isSettle(action)) continue
      const commandId = record.commandId
      let cleanup: string | null = null
      const result = await resendDelivery(delivery, record, commandId, {
        // The bridge's order: a spent record is dropped whatever its backoff.
        spent: (limit) => ({ warn: `github class: ${record.rule} for ${record.threadId} dropped after ${limit} failed sends` }),
        effect: effectOf(action, settleKey(action)),
        before: async () => {
          const due = await stillDue(action, commandId)
          if (due.ok) return 'go'
          return due.why === 'no longer due on the newest state' ? { drop: { reason: 'no-longer-due' } } : 'skip'
        },
        fence: (status, source) => (source === 'confirm' && status === 'store-down' ? 'skip' : { drop: { reason: 'claim-lapsed', warn: `github class: ${record.rule} for ${record.threadId} dropped, its claim lapsed or another process holds it` } }),
        ...settleHooks(action, (note) => {
          cleanup = note
        }),
      })
      if (result.outcome === 'stop') return
      if (result.outcome === 'sent' || result.outcome === 'failed' || result.outcome === 'lost') {
        const sent = performedOf(action, result, cleanup)
        log(`github class: resend ${action.rule} ${action.subject}: ${sent.outcome} (${sent.detail})`)
      }
    }
  }

  async function perform(action: AutomationAction): Promise<MergePerformed | null> {
    if (!(await options.holds())) return null
    lapsed = false
    let result: MergePerformed | null = null
    try {
      if (action.rule === 'auto-merge') {
        result = await mergeThenRecord(effectDeps, action)
        if (result.refused !== undefined) options.onMergeRefused?.(action.subject, action.headSha, result.refused)
      }
      else if (action.rule === 'close-claimed') result = await closeThenRecord(effectDeps, action)
      else if (action.rule === 'close-epic') result = await closeEpicThenRecord(effectDeps, action)
      else if (action.rule === 'close-superseded') result = await closeSupersededThenRecord(effectDeps, action)
      else if (action.rule === 'reviewer-nudge') result = await reviewerNudgeThenRecord(effectDeps, action)
      else if (action.rule === 'approval-nudge') result = await approvalNudgeThenRecord(effectDeps, action)
      else if (isSettle(action)) result = await settle(action)
    } catch (error) {
      warn(`github class: ${action.rule} for ${action.subject} failed: ${errorMessage(error)}`)
    }
    if (result !== null) log(`github class: ${action.rule} ${action.subject}: ${result.outcome} (${result.detail})`)
    await readBack()
    return result
  }

  /**
   * The repo's one merge for this pass. A candidate whose merge claim another runner holds, or whose refusal may last (`offerNext`, docketship#4801), does not use it: the lane is asked
   * again without that PR, so the next candidate in the lane's order merges (a held claim once starved every other PR of its repo).
   */
  async function performMerge(first: Extract<AutomationAction, { rule: 'auto-merge' }>, state: Fresh, held: ReadonlySet<SubjectKey>): Promise<void> {
    const skipped = new Set<SubjectKey>(held)
    let action = first
    for (;;) {
      const result = await perform(action)
      if (result?.claimHeld !== true && result?.offerNext !== true) return
      skipped.add(action.subject)
      const repo = action.pr.repo
      const next = dueIn(state, state.ledger, null, skipped).find((a): a is Extract<AutomationAction, { rule: 'auto-merge' }> => a.rule === 'auto-merge' && a.pr.repo === repo)
      if (next === undefined) return
      action = next
    }
  }

  /** The bridge's marker, label and epic-id syncs and the shared checks, over the hub's graphs and the lease-gated login. */
  const graphs = () => latest.graphs
  const markerSync = createMarkerSync({ graphs, gh: mergerGh, now, warn })
  const labelSync = createLabelSync({ graphs, rowOf, gh: mergerGh, now, warn, log: (subject, entry) => log(`github class: ${subject}: ${entry.op} ${entry.label} (${entry.reason})`) })
  const epicIdSync = createEpicIdSync({ graphs, gh: mergerGh, ...(writeGh === undefined ? {} : { writeGh }), writable: options.inputs.writableEpicIds ?? (() => false), ...(options.inputs.knownEpics === undefined ? {} : { known: options.inputs.knownEpics }), warn })

  async function syncs(github: GithubSnapshot): Promise<void> {
    const gated = async (name: string, step: () => Promise<unknown>): Promise<void> => {
      if (!(await options.holds())) return
      try {
        await step()
      } catch (error) {
        warn(`github class: ${name} failed: ${errorMessage(error)}`)
      }
    }
    await gated('marker sync', () => markerSync.reconcile())
    await gated('label sync', () => labelSync.reconcile())
    await gated('epic id sync', () => epicIdSync.reconcile())
    await gated('shared checks and wait restarts', async () => {
      const passed = await reconcileSharedChecks(
        {
          gh: mergerGh,
          ownerOnly: async (run) => {
            if (await options.holds()) await run()
          },
          readLedger: ledgerNow,
          recordAutomation: (record, commandId) => void write(record, commandId).catch((error: unknown) => warn(`github class: automation record (${record.rule}) not written: ${errorMessage(error)}`)),
          newId,
          now,
          warn,
          changed: (repo) => options.changed?.(repo),
          risk: (repo) => options.policy().repos[repo.toLowerCase()]?.risk,
        },
        github,
        rowOf,
      )
      // The bridge restarts a story waiting on a person, a date or a merge on each refresh, and with the checks that passed after the shared checks ran (`run()`); the hub does the same.
      const io = { row: rowOf, waitGh: mergerGh, warn }
      await restartExternalWaits(io, github, { problem: null }, now(), passed)
    })
  }

  async function pass(): Promise<void> {
    if (passing || !(await options.holds())) return
    passing = true
    lapsed = false
    try {
      await options.claims?.retryReleases()
      await retryPending()
      // The feed is drained only by a pass that holds the lease, so a subject taken here is evaluated here; a pass that fails keeps them for the next one.
      const batch = await options.rowFeed.take(FEED_CONSUMER)
      for (const subject of batch.subjects) {
        if (isStandingRow(rowOf(subject))) standing.add(subject)
        else standing.delete(subject)
      }
      carry = new Set([...batch.subjects, ...carry])
      // reqts/reviewer-nudge-72h.md: a PR whose 72 hours passed with no row change is read too (the snapshot read costs no I/O).
      const waiting = reviewerWaitSubjects((await options.github()).github.prs, ledgerNow().automation, now())
      // reqts/approvals-policy.md ("Nudge"): a PR or story whose approval wait passed `nudge_after` with no row change is read too.
      const policy = options.policy()
      const { github: snap } = await options.github()
      const approvalWaits = approvalWaitSubjects(snap.prs, snap.issues, (repo) => policy.repos[repo.toLowerCase()], ledgerNow().automation, currentOwner().login, now())
      const state = await fresh(new Set([...carry, ...standing, ...waiting, ...approvalWaits, ...(batchLane?.memberSubjects() ?? [])]))
      latest = { github: state.github, graphs: (await options.github()).graphs.map((g) => g.graph) }
      try {
        options.onRows?.([...standing].flatMap((subject) => rowOf(subject) ?? []).filter((row) => row.kind === 'pr'))
      } catch (error) {
        warn(`github class: onRows failed: ${errorMessage(error)}`)
      }
      // docketship#4084: the batch lane runs first. The PRs it holds are not the one-per-tick lane's, and a merge it made must show in the ledger that lane reads. A throw ends the pass, so no held PR merges outside its batch.
      const held = batchLane === null ? new Set<SubjectKey>() : await batchLane.run({ rows: state.scope.rows, rowOf, prs: state.github.prs, policy: options.policy(), autostartRepos: options.autostartRepos?.() ?? null })
      const after = batchLane === null ? state : { ...state, ledger: ledgerNow() }
      const actions = dueIn(after, after.ledger, null, held)
      const owed = new Set<SubjectKey>()
      for (const action of actions.filter((a) => automationClassOf(a.rule) === 'github')) {
        owed.add(action.subject)
        if (action.rule === 'auto-merge') await performMerge(action, after, held)
        else await perform(action)
      }
      carry = owed
      // The recovery's effect is a wake, which is the message class's: the hub sends it only while it holds that lease too (`staleRecoveryRunner`). Absent `holdsMessage`: the caller vouches for it.
      if ((await options.holds()) && staleRecoveryRunner({ github: true, message: (await options.holdsMessage?.()) ?? true }) === 'hub') await options.inputs.recoverStaleChecks?.({ rows: state.scope.rows, github: state.github, ledger: ledgerNow(), actions, policy: options.policy() })
      await syncs(state.github)
    } finally {
      passing = false
      if (rerun) {
        rerun = false
        wake()
      }
    }
  }

  /** A wake that arrived during a pass: one more pass runs after it. */
  let rerun = false
  /** The newest pass a wake started. */
  let woken: Promise<void> = Promise.resolve()
  /** Asks for a pass now: a batch deadline came due, or a check finished on a candidate. */
  function wake(): void {
    if (passing) {
      rerun = true
      return
    }
    woken = pass().catch((error: unknown) => warn(`github class: pass failed: ${errorMessage(error)}`))
  }

  return {
    /** One pass over the hub's inputs; it does nothing while the hub does not hold the github lease. */
    pass,
    /** docketship#4084: a finished check on `sha`, from a webhook delivery. A testing batch whose candidate it is gets one pass that reads its checks. */
    commitChecked(repo: string, sha: string): void {
      batchLane?.commitChecked(repo, sha)
    },
    /** Resolves when every pass a wake started has finished. */
    async settled(): Promise<void> {
      let seen: Promise<void>
      do {
        seen = woken
        await seen
      } while (seen !== woken)
    },
    /** Runs a pass now and every minute. A failed pass is reported and the loop goes on. */
    start(): void {
      if (stopLoop !== null) return
      const tick = (): void => void pass().catch((error: unknown) => warn(`github class: pass failed: ${errorMessage(error)}`))
      tick()
      stopLoop = (options.startLoop ?? createLoopStarter())(tick, PASS_MS)
    },
    close(): void {
      stopLoop?.()
      stopLoop = null
    },
  }
}

/** The number of an open PR of `repo` that closes story `number` (its head branch or a closing keyword in its body), read live from GitHub; undefined when none does. */
async function openPrClosing(gh: Pick<GitHubPort, 'run'>, repo: string, number: number): Promise<number | undefined> {
  const out = (await gh.run(['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '100', '--json', 'number,headRefName,body'], { repo })).stdout
  const prs = JSON.parse(out) as Array<{ number?: unknown; headRefName?: unknown; body?: unknown }>
  if (!Array.isArray(prs)) return undefined
  const found = prs.find((pr) => (typeof pr.headRefName === 'string' && storyNumberOfBranch(pr.headRefName) === number) || (typeof pr.body === 'string' && closingIssuesFromBody(pr.body, repo).includes(number)))
  return typeof found?.number === 'number' ? found.number : undefined
}
