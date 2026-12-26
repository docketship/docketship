// docketship#2288 (reqts/hub-automation.md, story 7): the launch class's other rules on the hub, under `automation:owner:launch`.
// Each rule is the bridge's own pick (src/app/autostart-tick.ts calls the same functions) over the hub's inputs; its effects go through the hub's launch verbs (`row-launch-verbs.ts`),
// the agent's `restore` and `check` commands, and the shared `automation` set. Every record carries the bridge's rule name, `threadId`, `key` and `value`, so a bridge reads it as its own.
// The order is the bridge's: quota relaunch, superseded heal, epic verify, brief rewrite, parked answer (the hub's own, reqts/parked-answer-pass.md),  retry, config retry, internal retry (reqts/internal-error-retry.md), cause-cleared heal, restore, cleanup, then fix-exhausted, fix-deferred, wake-parked, fix, done-check and post-merge. The hub's own `adopt-orphan` (reqts/adopt-orphan-issues.md) runs after autostart, in `rules.adopt`.
// Cleanup (docketship#838) runs through the hub's `cleanup` launch, which keeps the covered stories in the launch record's args.
// The no-push retry (`fixRetries`, after fix) is the hub's own: a bridge never runs it.
import type { AutomationRecord, GithubSnapshot, LaunchRecord, LedgerSnapshot, PolicySnapshot, PrSnapshot, Row, SubjectKey, ThreadFacts, UnsetVariableItem } from '../../../src/core/model.ts'
import { isConfigFault, pickConfigRetries } from '../../../src/core/config-block.ts'
import { CAUSE_CLEARED_INVARIANT, pickCauseClearedRetries } from '../../../src/core/cause-cleared.ts'; import { OUTAGE_RETRY_RULE, pickOutageRetries } from '../../../src/core/outage-retry.ts'; import { INTERNAL_RETRY_RULE, pickInternalRetries } from '../../../src/core/internal-retry.ts'; import { pickReviewRelaunches, REVIEW_RELAUNCH_RULE } from '../../../src/core/review-relaunch.ts'
import { healBlocked, healRecord, type HealInput } from '../../../src/core/heal.ts'
import { restoreFailedValue, stuckOf, stuckThreadId } from '../../../src/core/retry.ts'
import { pickWakeRepeats } from '../../../src/core/wake-gate.ts'
import { postMergeFixText, postMergeQuestion, wakeRepeatQuestion, type ParkQuestion } from '../../../src/core/park-question.ts'
import { looksDoneBackfillKey, looksDoneCloseComment, looksDoneKey, looksDoneQuestion, looksDoneVerdict, pickLooksDone, pickLooksDoneBackfill, pickLooksDoneIntents, pickLooksDoneRetractions, looksDoneAsks } from '../../../src/core/looks-done.ts'
import { pickPostMergeFixes, postMergeFixStarted, postMergeSubjectOf } from '../../../src/core/post-merge-fix.ts'
import { pickBriefRewrites, rewriteInstruction, type BriefRewritePick } from '../../../src/core/brief-rewrite.ts'
import { PARKED_ANSWER_TEXT, pickParkedAnswers, type ParkedAnswerPick } from '../../../src/core/parked-answer.ts'
import { adoptOrphanText, pickAdoptOrphans, type AdoptOrphanPick } from '../../../src/core/adopt-orphans.ts'
import { RECOMMENDATION_WRITE_TEXT, pickRecommendationWrites, type RecommendationWritePick } from '../../../src/core/recommendation-write.ts'
import { briefCommand } from '../../../src/templates/templates.ts'
import { DONE_CHECK_CONTEXT, parseDoneCheckItems } from '../../../src/done-check/done-check.ts'
import { DEFAULT_FIX_SKIP_CHECKS } from '../../../src/core/process-checks.ts'
import { gatedPolicy } from '../../../src/launch/autostart-pick.ts'
import { FIX_CONFLICT_ONLY } from '../../../src/core/held-conflict.ts'
import { MOSCOW_REVIEW_RULE, MOSCOW_STATUS_CONTEXT, MOSCOW_STATUS_RULE, pickMoscowReviews, pickMoscowStatuses } from '../../../src/launch/moscow-review.ts'
import { FIX_ESCALATED_RELAUNCH, type DoneCheckPick, redOrConflictingPrs, cleanupCoversOf, epicVerifySkips, pickCleanups, pickAiFixes, pickAiReviews, collaboratorKey, doneCheckCollaboratorLookups, pickDoneChecks, pickEpicVerifies, fixDecisionsOf, pickFixRetries, pickRestores, pickRetries, pickSupersededLaunches, type FixInput, type FixPick, type RetryPick } from '../../../src/launch/autostart.ts'
import { failedValue, failureCodeSince } from '../../../src/launch/config-fault.ts'
import { fixEndings, fixEscalation, fixSettledNoPush, type FixRecordsOf } from '../../../src/launch/fix-ending.ts'
import { baseShaOf } from '../../../src/core/stuck-automation.ts'
import { FIX_CLOSED_RULE, STATUS_RERUN_RULE, STORY_REOPENED_RULE } from '../../../src/core/stuck-automation.ts'
import { liveCloseBar, pickStatusReruns, pickStuckCloses, type StatusRerunPick, type StuckClosePick, type StuckPickInput } from '../../../src/launch/stuck-automation.ts'
import { fixRetryReader, pickBaseSights } from '../../../src/launch/fix-retry.ts'; import { DEVELOP_GREEN_RULE, DEVELOP_RED_RULE, STALE_RED_RULE, WATCHED_BRANCH, developSights, pickStaleReds, type StaleRedInput } from '../../../src/launch/stale-red.ts'
import { pickQuotaRelaunches, quotaFailureOf, quotaLaneRecords, quotaRelaunchInstance, quotaRowOf, QUOTA_RELAUNCH_REFUSED } from '../../../src/launch/quota.ts'
import { isNothingLaunched } from './launch-refusal.ts'
import { isAttemptSubject } from '../../../src/core/attempt-launch.ts'
import { runningThreadCount, type RunningCounts } from '../../../src/launch/start-queue.ts'
import { autostartBudget, autostartThreadCap, type EffectiveLimits } from '../../../src/limits/effective.ts'
import { escalationComment, fixLaunchComment, pickPostMergeEscalations, pickPostMerges, postMergeAttemptCounter, POST_MERGE_RUN_LIMIT, unsetVariableComment, type PostMergeIntent } from '../../../src/github-writes/post-merge.ts'
import type { EffectRef } from '../../../src/state/effect-claims.ts'
import type { CleanupRow } from '../../../src/launch/autostart.ts'
import type { LaunchRunnerOptions } from './automation-launch.ts'
import { createPicksMemo } from './launch-picks-memo.ts'
import type { LaunchCounts } from './launch-pool.ts'
import { DONE_CHECK_LIMIT_MS, RunLimitError, withRunLimit } from '../../core/src/run-limit.ts'
import { worktreeProbeOf } from '../../../src/launch/cause-probes.ts'; import { createRetryBackoff } from './retry-backoff.ts'

/** What one pass of the rules reads: the hub's inputs for the bridge's picks. `rows` leave out a repo Settings turned off and a repo T3 refused a launch for; `allRows` keep them. */
export interface LaunchInputs {
  at: Date
  github: GithubSnapshot
  ledger: LedgerSnapshot
  policy: PolicySnapshot
  threads: readonly ThreadFacts[]
  launches: readonly LaunchRecord[]
  rows: Row[]
  allRows: Row[]
  /**
   * docketship#2703: the runner passes only the rows a launch pick could take (`rows` and `allRows` hold the candidate pool), with the maintained running-thread counts and a lookup of one row by key.
   * The shadow pass hands every row and none of these, so its picks count over the rows.
   */
  running?: LaunchCounts
  rowOf?: (key: SubjectKey) => Row | undefined
  /** docketship#3053: the Fix records of one PR row, from the maintained automation index. The Fix picks read the records of the rows they decide. Absent (the shadow pass, a hub with no index yet): one walk of `ledger.automation` groups them. */
  fixRecordsOf?: FixRecordsOf
}

/** The running-thread counts the picks read for the rows Settings left reachable (`rows`). Absent for the shadow pass: the picks count the rows they are handed. */
const reachableRunning = (d: LaunchInputs): { running?: RunningCounts } => (d.running === undefined ? {} : { running: { total: d.running.reachable, inRepo: d.running.inRepo } })
/** Every row's running threads, repos Settings turned off included. */
const runningAll = (d: LaunchInputs): number => d.running?.all ?? runningThreadCount(d.allRows)

/** What the rules share with the runner that owns the pass. */
export interface LaunchRuleCore {
  options: LaunchRunnerOptions
  closed(): boolean
  /** Reads everything again; null while GitHub has a problem. */
  fresh(): Promise<LaunchInputs | null>
  limits(): EffectiveLimits
  hour(at: Date, records?: readonly LaunchRecord[]): { own: number; peer: number }
  /** The stories whose launch answered and whose thread the rows do not list yet. */
  unseen(d: LaunchInputs): string[]
  /** Counts a launch that answered as running until the rows show its thread. */
  launched(key: string): void
  queued(d: LaunchInputs): (key: SubjectKey) => boolean
}

type Outcome = 'launched' | 'skipped' | 'stop'

interface Effect {
  what: string
  key: string
  op: string
  flags?: { unsettled?: boolean; cleanup?: readonly CleanupRow[]; text?: string; instanceId?: string; /** docketship#3835: the escalated Fix's brief addendum; its presence runs the Fix on the escalation model. */ escalation?: string }
  claim?: EffectRef
  /** Runs after the claim and before the verb: writes the record that spends the rule's one try. */
  before?: (d: LaunchInputs) => Promise<void>
  /** True when the claim stays held after the verb threw (the try is spent). */
  spends: (error: unknown) => boolean
  /** Runs when the verb threw after `before` did. */
  failed?: (error: unknown) => Promise<void>
  /** True while the rule still picks this row against the rows as they read now. */
  stillPicked: (d: LaunchInputs) => boolean
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** docketship#167: the paths a merged PR changed and the stories it closes, read together. */
const changedPathsOf = async (changedPaths: (repo: string, pr: number) => Promise<string[]>, closingStories: (repo: string, pr: number) => Promise<number[]>, intent: { repo: string; pr: number }): Promise<{ changedPaths: string[]; closing: number[] }> => ({
  changedPaths: await changedPaths(intent.repo, intent.pr),
  closing: await closingStories(intent.repo, intent.pr),
})
const byNewest = (a: LaunchRecord, b: LaunchRecord): number => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0)

/** What the slot-spending picks read besides the rows: the hourly budget, the thread cap left, the repo policy gate, the queue test and the ledger's records. */
export interface LaunchSlots {
  slotBudget: number | null
  cap: number
  policyOf: ReturnType<typeof gatedPolicy>
  queued: (key: SubjectKey) => boolean
  automation: readonly AutomationRecord[]
  /** The hub can rerun the failed CI jobs of a checks-only head whose Fix settled with no push, so that rerun goes before a relaunch. */
  rerunsChecks?: boolean; updatesStale?: boolean // docketship#3844: the hub updates a PR branch whose red check predates a fixed develop, so the Fix scan leaves that PR alone
}

/**
 * The probes the cause-cleared pick reads. `worktreeClear` holds the thread ids of failed `worktree` launches whose path the agent reported clear; `buildId` is the build this hub runs.
 * Both are absent when the hub cannot read them (the shadow pass, an agent that does not serve `worktree-clear`): the pick then leaves a `worktree` or `internal` failure with the owner.
 */
export interface LaunchProbes {
  instanceEnabled(instance: string): boolean
  projectResolves(repo: string): boolean
  worktreeClear?: ReadonlySet<string>
  buildId?: string
  /** docketship#5307: whether a launch on a machine can reach T3 (`AgentLink.t3Answers`). Absent: a `t3-unreachable` failure retries once any agent is connected. */
  t3Answers?(machine: string | undefined): boolean
}

/** The picks below are the bridge's own pure functions over the hub's inputs. */
const quotaPicks = (d: LaunchInputs, overflow: boolean, claudeInstances?: readonly string[]): SubjectKey[] => pickQuotaRelaunches({ rows: d.rows, automation: d.ledger.automation, now: d.at, overflow, ...(claudeInstances === undefined ? {} : { claudeInstances }) })

function retryPicks(d: LaunchInputs, s: LaunchSlots): RetryPick[] {
  // #838: a row stuck on a cleanup thread is not a stuck story run; a Start new there would stop the cleanup and build an unfixed story.
  const cleanupThreads = new Set(d.launches.filter((l) => l.kind === 'cleanup').map((l) => l.threadId))
  const onCleanup = (row: Row): boolean => {
    const stuck = stuckOf(row.state)
    return stuck?.kind === 'thread' && cleanupThreads.has(stuck.threadId)
  }
  return pickRetries({ slotBudget: s.slotBudget, rows: d.rows.filter((row) => !onCleanup(row)), issues: d.github.issues, policyOf: s.policyOf, maxThreads: s.cap, queued: s.queued, automation: s.automation, threads: d.threads, launches: d.launches, now: d.at })
}

const configRetryPicks = (d: LaunchInputs, s: LaunchSlots) => pickConfigRetries({ slotBudget: s.slotBudget, rows: d.rows, launches: [...d.launches].sort(byNewest), automation: d.ledger.automation, threads: d.threads, queued: s.queued })

const causeClearedPicks = (d: LaunchInputs, s: LaunchSlots, probes: LaunchProbes) =>
  pickCauseClearedRetries({
    slotBudget: s.slotBudget,
    rows: d.rows,
    // docketship#2315: an `internal` failure is read only when its shared record carries the build that recorded it, and only against the build this hub runs.
    launches: d.launches.filter((l) => l.errorCode !== 'internal' || (probes.buildId !== undefined && typeof l.failedBuild === 'string')),
    automation: s.automation,
    issues: d.github.issues,
    policyOf: s.policyOf,
    nowMs: d.at.getTime(),
    queued: s.queued,
    probes: { instanceEnabled: probes.instanceEnabled, projectResolves: probes.projectResolves, worktreeClear: probes.worktreeClear ?? new Set<string>(), buildId: probes.buildId ?? '', ...(probes.t3Answers === undefined ? {} : { t3Answers: probes.t3Answers }) },
  })

const restorePicks = (d: LaunchInputs, disabledRepos: readonly string[]) => pickRestores({ rows: d.allRows.filter((r) => !disabledRepos.includes(r.repo.toLowerCase())), automation: d.ledger.automation })

const epicVerifyInput = (d: LaunchInputs, s: LaunchSlots) => ({ rows: d.rows, issues: d.github.issues, automation: d.ledger.automation, launches: d.launches, queued: s.queued, maxThreads: s.cap, ...reachableRunning(d) })

const fixEndingReads = (threads: LaunchInputs['threads'], automation: readonly AutomationRecord[] | FixRecordsOf): Pick<FixInput, 'fixEnding' | 'fixLost' | 'fixSettled' | 'fixNewest' | 'fixWaitedOnMergeHold' | 'fixWaitedOnChecks' | 'fixCancelledRun'> => {
  const endings = fixEndings(threads, automation)
  return { fixEnding: endings.note, fixLost: endings.lost, fixSettled: endings.settled, fixNewest: endings.newest, fixWaitedOnMergeHold: endings.waitedOnMergeHold, fixWaitedOnChecks: endings.waitedOnChecks, fixCancelledRun: endings.cancelledRun }
}

const fixInput = (d: LaunchInputs, s: LaunchSlots): FixInput => ({ slotBudget: s.slotBudget, rows: d.rows, issues: d.github.issues, prs: d.github.prs, policyOf: s.policyOf, maxThreads: s.cap, queued: s.queued, automation: s.automation, launches: d.launches, envs: d.github.envs, ...fixEndingReads(d.threads, d.fixRecordsOf ?? s.automation), mergeHoldOf: (repo) => d.policy.repos[repo.toLowerCase()]?.mergeHold, fixSkipChecksOf: (repo) => d.policy.repos[repo.toLowerCase()]?.fixSkipChecks ?? DEFAULT_FIX_SKIP_CHECKS, ...(s.rerunsChecks === true ? { rerunsChecks: true } : {}), ...(s.updatesStale === true ? { staleRed: staleRedOf(d, s) } : {}), ...(d.fixRecordsOf === undefined ? {} : { fixRecordsOf: d.fixRecordsOf }), now: d.at, ...reachableRunning(d), ...(d.rowOf === undefined ? {} : { rowOf: d.rowOf }) })

/** docketship#4856: the stuck-automation picks read the autostart gate for the repo and its merge-hold lists and process checks from the unfiltered policy. */
const stuckInput = (d: LaunchInputs, s: Pick<LaunchSlots, 'policyOf' | 'queued'>): StuckPickInput => {
  let byKey: Map<SubjectKey, Row> | undefined
  return {
    rows: d.rows,
    rowOf: d.rowOf ?? ((key) => (byKey ??= new Map(d.allRows.map((row) => [row.key, row]))).get(key)),
    prs: d.github.prs,
    issues: d.github.issues,
    envs: d.github.envs,
    threads: d.threads,
    ledger: d.ledger,
    launches: d.launches,
    policyOf: (repo) => {
      const own = d.policy.repos[repo.toLowerCase()]
      const listed = s.policyOf(repo)
      return own === undefined || listed === undefined ? undefined : { autostart: listed.autostart, mergeHold: own.mergeHold, fixSkipChecks: own.fixSkipChecks }
    },
    queued: s.queued,
    now: d.at,
  }
}

/** docketship#4856: the most status reruns and closes the hub sends in any hour, over every repo, so a backlog (the first deploy) cannot fire all at once. */
const STATUS_RERUNS_PER_HOUR = 5
const STUCK_CLOSES_PER_HOUR = 3

/** How many more of `rule`'s effects this hour allows: `cap` less the rows that got one in the last hour, and never more than the slot budget (0 while autostart is paused, the hourly budget is spent or the load holds). */
const stuckAllowance = (d: LaunchInputs, s: LaunchSlots, rule: string, cap: number): number => {
  const since = d.at.getTime() - 3_600_000
  const recent = new Set(d.ledger.automation.filter((r) => r.rule === rule && Date.parse(r.at) > since).map((r) => r.threadId))
  return Math.max(0, Math.min(cap - recent.size, s.slotBudget ?? cap))
}
const statusRerunPicks = (d: LaunchInputs, s: LaunchSlots, how: StatusRerunPick['how']): StatusRerunPick[] => {
  const allowed = stuckAllowance(d, s, STATUS_RERUN_RULE, STATUS_RERUNS_PER_HOUR)
  return allowed === 0 ? [] : pickStatusReruns(stuckInput(d, s)).slice(0, allowed).filter((pick) => pick.how === how)
}
const stuckClosePicks = (d: LaunchInputs, s: LaunchSlots): StuckClosePick[] => {
  const allowed = stuckAllowance(d, s, FIX_CLOSED_RULE, STUCK_CLOSES_PER_HOUR)
  return allowed === 0 ? [] : pickStuckCloses(stuckInput(d, s)).slice(0, allowed)
}

/** docketship#2349: the `ai-review` pick reads the autostart gate for the repo, and the repo's own `afterPr` and review standard from the unfiltered policy. */
const aiReviewInput = (d: LaunchInputs, s: LaunchSlots): Parameters<typeof pickAiReviews>[0] => ({
  rows: d.rows,
  prs: d.github.prs,
  automation: s.automation,
  policyOf: (repo) => {
    const own = d.policy.repos[repo.toLowerCase()]
    const listed = s.policyOf(repo)
    return own === undefined || listed === undefined ? undefined : { autostart: listed.autostart, afterPr: own.afterPr, reviewStandard: own.reviewStandard }
  },
  maxThreads: s.cap,
  slotBudget: s.slotBudget,
  queued: s.queued,
})

/** docketship#4303: the MoSCoW review pick reads the autostart gate for the repo and the repo's own `fix.skip_checks` from the unfiltered policy. */
const moscowReviewInput = (d: LaunchInputs, s: LaunchSlots): Parameters<typeof pickMoscowReviews>[0] => ({
  rows: d.rows,
  prs: d.github.prs,
  automation: s.automation,
  policyOf: (repo) => {
    const own = d.policy.repos[repo.toLowerCase()]
    const listed = s.policyOf(repo)
    return own === undefined || listed === undefined ? undefined : { autostart: listed.autostart, fixSkipChecks: own.fixSkipChecks }
  },
  maxThreads: s.cap,
  slotBudget: s.slotBudget,
  queued: s.queued,
})

/** docketship#3992: how long the hub keeps GitHub's answer on whether an editor is a collaborator. */
const COLLABORATOR_TTL_MS = 10 * 60_000

/** docketship#3877: the done-check pick reads the autostart gate for the repo, and the repo's own `trusted_authors` and `risk` from the unfiltered policy, to tell a trusted body edit from an outside one. */
const doneCheckPolicyOf = (d: LaunchInputs, s: Pick<LaunchSlots, 'policyOf'>): Parameters<typeof pickDoneChecks>[0]['policyOf'] => (repo) => {
  const own = d.policy.repos[repo.toLowerCase()]
  const listed = s.policyOf(repo)
  return own === undefined || listed === undefined ? undefined : { autostart: listed.autostart, trustedAuthors: own.trustedAuthors, risk: own.risk, checks: own.checks }
}

/** docketship#2433: the `ai-fix` pick reads the same gate and review standard as the review pick. */
const aiFixInput = (d: LaunchInputs, s: LaunchSlots): Parameters<typeof pickAiFixes>[0] => ({ ...aiReviewInput(d, s), now: d.at })

/** docketship#3583: the stories that get a rewrite thread, as many as the thread cap leaves room for. */
const briefRewritePicks = (d: LaunchInputs, s: LaunchSlots): BriefRewritePick[] => pickBriefRewrites({ rows: d.rows, issues: d.github.issues, automation: s.automation, queued: s.queued, gated: (repo) => s.policyOf(repo.toLowerCase())?.autostart != null, owned: new Set(retryPicks(d, s).map((p) => p.key)) }).slice(0, Math.max(0, s.cap - runningAll(d)))

/**
 * reqts/parked-answer-pass.md: the idle stories whose parked question is not owner-only, as many as the thread cap leaves room for. The gate is autostart's (`policyOf` leaves a listed repo an `autostart`),
 * and a paused autostart (a budget of 0) picks none; a paused or disabled repo's rows are already out of `d.rows`.
 */
const parkedAnswerPicks = (d: LaunchInputs, s: LaunchSlots): ParkedAnswerPick[] => 
  s.slotBudget === 0
    ? []
    : pickParkedAnswers({ rows: d.rows, automation: s.automation, queued: s.queued, gated: (repo) => s.policyOf(repo.toLowerCase())?.autostart != null, ownerOnlyOf: (repo) => d.policy.repos[repo.toLowerCase()]?.answerOwnerOnly, ruleVersionOf: (repo) => d.policy.repos[repo.toLowerCase()]?.answerRuleVersion ?? '' }).slice(0, Math.max(0, s.cap - runningAll(d)))

/**
 * reqts/adopt-orphan-issues.md: the idle stories no open epic lists, as many as the thread cap leaves room for. The gate is autostart's, as for `parkedAnswerPicks`.
 */
const adoptOrphanPicks = (d: LaunchInputs, s: LaunchSlots): AdoptOrphanPick[] =>
  s.slotBudget === 0
    ? []
    : pickAdoptOrphans({ issues: d.github.issues, rows: d.rows, automation: s.automation, queued: s.queued, gated: (repo) => s.policyOf(repo.toLowerCase())?.autostart != null }).slice(0, Math.max(0, s.cap - runningAll(d)))

/**
 * reqts/no-invented-pick.md: the idle stories whose answer card has no recommendation, as many as the thread cap leaves room for. The gate is autostart's, as for `parkedAnswerPicks`,
 * and a row that rule picks this pass is left to it.
 */
const recommendationWritePicks = (d: LaunchInputs, s: LaunchSlots): RecommendationWritePick[] =>
  s.slotBudget === 0
    ? []
    : pickRecommendationWrites({ rows: d.rows, automation: s.automation, queued: s.queued, gated: (repo) => s.policyOf(repo.toLowerCase())?.autostart != null, parkedAnswerKeys: new Set(parkedAnswerPicks(d, s).map((p) => p.key)) }).slice(0, Math.max(0, s.cap - runningAll(d)))

export function createLaunchRules(core: LaunchRuleCore) {
  const { options } = core
  const warn = options.warn ?? (() => undefined)
  const iso = (): string => options.now().toISOString()
  const record = (rec: Omit<AutomationRecord, 'at'>, id: string = options.newId()): Promise<void> => (options.automation === undefined ? Promise.resolve() : options.automation.record(id, { ...rec, at: iso() } as AutomationRecord))
  /** The `fix` record of a Fix sent on `headSha`, then (docketship#4542) the base head `d` holds as it is sent (`fix-noop-base`): the no-push retry reads a later base head as one this Fix never saw. */
  const recordFixLaunch = async (d: LaunchInputs, key: SubjectKey, headSha: string, value: string | null): Promise<void> => {
    await record({ threadId: key, rule: 'fix', key: headSha, value })
    const pr = d.github.prs.find((p) => p.key === key)
    const baseSha = pr === undefined ? null : baseShaOf(pr, d.github.envs)
    if (baseSha !== null) await record({ threadId: key, rule: 'fix-noop-base', key: headSha, value: baseSha })
  }
  const holds = async (): Promise<boolean> => !core.closed() && (await options.holds())
  /** Epic-verify skips already logged, by epic key. */
  const verifySkipLogged = new Map<string, string>()
  /** docketship#4742: the done-check runs the hub has sent and not seen end, by PR key, each with the agent machine it runs on. */
  const checksInFlight = new Map<string, string>()
  /** docketship#3992: `gh api repos/<repo>/collaborators/<login>` answers by {@link collaboratorKey}, kept {@link COLLABORATOR_TTL_MS} so a pass asks GitHub once per editor, not once per tick. */
  const collaboratorAnswers = new Map<string, { confirmed: boolean; at: number }>()
  const postMergesInFlight = new Set<string>(); const backoff = createRetryBackoff(options.now, warn)
  const looksDoneInFlight = new Set<string>()
  let looksDoneBackfilling = false

  /** The inputs of the picks that spend an hourly slot or a thread slot, as the bridge's tick builds them. */
  const slots = (d: LaunchInputs) => {
    const limits = core.limits()
    const hour = core.hour(d.at, d.launches)
    const unseen = core.unseen(d)
    return {
      limits,
      slotBudget: autostartBudget(limits, hour.own, hour.peer),
      cap: autostartThreadCap(limits, 0) - unseen.length,
      policyOf: gatedPolicy(d.policy, options.sources.autostartRepos()),
      queued: core.queued(d),
      automation: d.ledger.automation,
      rerunsChecks: options.ciRerun !== undefined, updatesStale: options.prUpdate !== undefined,
    }
  }

  /** docketship#155: the rules' last picks, reused while their inputs stand (`launch-picks-memo.ts`). */
  const picksMemo = createPicksMemo()
  const worldKeys = new WeakMap<LaunchInputs, readonly unknown[]>()
  /**
   * Everything a pick reads, as values that compare by identity: the snapshot's arrays and the policy (the sources serve the same object until they change), each row and thread one by one (the pool and the thread list
   * are new arrays on every read), and what `slots` builds from (the limits, the autostart launches (read again into a new array each time, so as a string), the repo list, the start queue and the launches not yet seen). The instant is left out: `PICKS_REUSE_MS` bounds it.
   */
  const worldKey = (d: LaunchInputs): readonly unknown[] => {
    const held = worldKeys.get(d)
    if (held !== undefined) return held
    const key = [
      d.github.prs, d.github.issues, d.github.envs, d.ledger.automation, d.ledger.launches, d.ledger.foreign, d.policy, d.running?.all, d.running?.reachable, d.fixRecordsOf === undefined, d.rowOf === undefined,
      JSON.stringify(core.limits()), options.sources.autostartLaunches().map((l) => `${l.machine}@${l.attemptedAt}`).join(","), (options.sources.autostartRepos() ?? []).join(','), options.sources.startQueue().join(','), core.unseen(d).join(','),
      d.rows.length, ...d.rows, d.allRows.length, ...d.allRows, ...d.threads,
    ]
    worldKeys.set(d, key)
    return key
  }
  /** The picks of `rule` over `d`, as last computed when nothing they read has changed (docketship#155). Only the loop that walks the picks reads this; the check right before a launch computes the picks again. */
  const reuse = <T>(rule: string, d: LaunchInputs, compute: (d: LaunchInputs) => T, extra: readonly unknown[] = []): T => picksMemo.read(rule, [...worldKey(d), ...extra], d.at.getTime(), () => compute(d))

  /** One automatic launch: the pick checked again, admission, the claim, the spent record, the verb. */
  async function run(effect: Effect): Promise<Outcome> {
    if (!(await holds())) return 'stop'
    const d = await core.fresh()
    if (d === null || !effect.stillPicked(d)) return 'skipped'
    // A claim already held (an earlier send of this effect, or one in flight) ends the pass here. Admission is a logged press of its own, so asking it first wrote an accepted `fix` entry to the row log every pass
    // (`pr:acme/widgets#2335`, 500 entries in 63 min). A stuck claim of this hub falls through: `claim` below repairs it.
    if (effect.claim !== undefined) {
      const found = await options.effects.inspect(effect.claim)
      if (found !== null && !found.stuck) return 'skipped'
    }
    try {
      await options.admits?.(effect.key, effect.op, effect.flags)
    } catch (error) {
      warn(`hub launch: ${effect.what} not launched: ${message(error)}`)
      return 'skipped'
    }
    if (!(await holds())) return 'stop'
    let claim: Awaited<ReturnType<typeof options.effects.claim>> | null = null
    if (effect.claim !== undefined) {
      claim = await options.effects.claim(effect.claim)
      if (!claim.claimed) {
        warn(`hub launch: ${effect.what} not launched: ${claim.detail}`)
        return 'skipped'
      }
      if (!(await holds())) {
        await options.effects.release(claim.claim)
        return 'stop'
      }
    }
    const release = async (): Promise<void> => {
      if (claim?.claimed === true) await options.effects.release(claim.claim)
    }
    let spent = false
    let result: { queued: boolean }
    try {
      if (effect.before !== undefined) {
        await effect.before(d)
        spent = true
      }
      result = await options.launch(effect.key, effect.op, effect.flags)
    } catch (error) {
      if (!effect.spends(error)) await release()
      warn(`hub launch: ${effect.what} failed: ${message(error)}`)
      if (spent && effect.failed !== undefined) await effect.failed(error).catch((thrown: unknown) => warn(`hub launch: ${effect.what}: the failure was not recorded: ${message(thrown)}`))
      return 'skipped'
    }
    // A press the verb queued, or answered with a live thread, started nothing.
    if (result.queued) {
      await release()
      return 'skipped'
    }
    if (claim?.claimed === true && (await options.effects.confirm(claim.claim, { done: iso() })) === 'stale') warn(`hub launch: ${effect.what}: its claim lapsed before the launch was marked done`)
    core.launched(effect.key)
    return 'launched'
  }

  /** The bridge's `runHeal`: the 24 h cap over every record, then the `heal:<invariant>` record, then the repair. A repair that throws still counts as spent. */
  async function heal(d: LaunchInputs, input: HealInput, repair: () => Promise<void>): Promise<'repaired' | 'failed' | 'capped'> {
    if (healBlocked(d.ledger.automation, input.subject, input.invariant, options.now())) return 'capped'
    const rec = healRecord({ ...input, at: iso() })
    const commandId = options.newId()
    await record({ threadId: rec.threadId, rule: rec.rule, key: rec.key, value: rec.value }, commandId)
    try {
      await repair()
    } catch {
      return 'failed'
    }
    // docketship#5009: a repair that repeats files or comments its `self-heal` story, as `HubHeal.run` does. A failure of the story never undoes the repair.
    await options.escalate?.({ ...input, at: rec.at, commandId }).catch((error: unknown) => warn(`hub launch: the story for ${input.invariant} was not filed or commented: ${message(error)}`))
    return 'repaired'
  }

  /** docketship#817: a thread that died on a quota error blocks its lane, and its story starts again on the lane with room, or at the reset. */
  async function quota(out: string[]): Promise<void> {
    if (options.laneOf === undefined) return
    const first = await core.fresh()
    if (first === null) return
    let wrote = false
    for (const rec of quotaLaneRecords({ rows: first.allRows, automation: first.ledger.automation, now: first.at, laneOf: (threadId) => options.laneOf?.(threadId) ?? null, ...(options.instanceOf === undefined ? {} : { instanceOf: (threadId: string) => options.instanceOf?.(threadId) ?? null }) })) {
      if (!(await holds())) return
      await record({ threadId: rec.threadId, rule: rec.rule, key: rec.key, value: rec.value })
      wrote = true
    }
    if (wrote) await options.sources.settle()
    // docketship#2315: the hub reads `modelSelect.overflow` from the shared store, so the answer may be async; one read serves the pass.
    const overflow = (await options.overflow?.()) === true
    const claudeInstances = options.claudeInstances?.() ?? []
    const picksOf = (d: LaunchInputs): SubjectKey[] => quotaPicks(d, overflow, claudeInstances)
    const d0 = wrote ? await core.fresh() : first
    if (d0 === null) return
    for (const key of reuse('quota', d0, picksOf, [overflow, claudeInstances.join(',')])) {
      if (runningAll(d0) + core.unseen(d0).length >= autostartThreadCap(core.limits(), 0)) return
      const failed = ((): ReturnType<typeof quotaFailureOf> => {
        const row = quotaRowOf(d0.allRows, key)
        return row === undefined ? null : quotaFailureOf(row)
      })()
      if (failed === null) continue
      // docketship#3803: an explicit account, so the relaunch cannot land on the blocked one.
      const instanceId = quotaRelaunchInstance({ automation: d0.ledger.automation, now: d0.at, claudeInstances })
      const relaunchId = options.newId()
      const outcome = await run({
        what: `quota relaunch ${key}`,
        key,
        // docketship#4212: an attempt has no row to press Start new on; its relaunch is the story's `relaunch-attempt` verb, which keeps the attempt's subject, branch, group and model.
        op: isAttemptSubject(key) ? 'relaunch-attempt' : 'start-new',
        ...(instanceId === undefined ? {} : { flags: { instanceId } }),
        claim: { subject: key, kind: 'launch', instance: `quota:${failed.threadId}` },
        // Written before the launch, so a crash in between counts the relaunch as spent and the story is never relaunched twice for one failure.
        before: () => record({ threadId: failed.threadId, rule: 'quota-relaunch', key, value: failed.lane }, relaunchId),
        // docketship#4672: a verb that refused before it asked the agent (thread cap full, no machine with room) started nothing, so the try goes back and the next tick picks the attempt again.
        spends: (error) => !isNothingLaunched(error),
        failed: async (error) => {
          if (!isNothingLaunched(error)) return
          await options.automation?.mark(relaunchId, 'dropped', { threadId: failed.threadId, rule: 'quota-relaunch', key, value: QUOTA_RELAUNCH_REFUSED, at: iso() })
        },
        stillPicked: (d) => picksOf(d).includes(key),
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(key)
    }
  }

  /** docketship#1933: a failed launch older than an open closing PR's creation did not open that PR; the hub dismisses it once as `heal:superseded`. */
  async function superseded(): Promise<void> {
    const d = await core.fresh()
    if (d === null || options.dismissLaunch === undefined) return
    for (const pick of pickSupersededLaunches({ launches: d.launches, issues: d.github.issues, prs: d.github.prs })) {
      if (!(await holds())) return
      const fresh = await core.fresh()
      if (fresh === null) return
      const outcome = await heal(fresh, { subject: pick.subject, invariant: 'superseded', cause: pick.cause }, async () => void (await options.dismissLaunch?.(pick.subject, pick.threadId, iso())))
      if (outcome === 'failed') warn(`hub launch: heal:superseded ${pick.subject} failed to dismiss launch ${pick.threadId}`)
    }
  }

  /** The children wait is the durable trigger; the `epic-verify` record spends it before the launch. */
  async function verify(out: string[]): Promise<void> {
    const inputOf = (d: LaunchInputs) => epicVerifyInput(d, slots(d))
    const first = await core.fresh()
    if (first === null) return
    // docketship#1941: an epic at `need: verify` that the pick leaves out is logged with its reason, once per reason.
    const skips = epicVerifySkips(inputOf(first))
    for (const key of [...verifySkipLogged.keys()]) if (!skips.some((skip) => skip.key === key)) verifySkipLogged.delete(key)
    for (const skip of skips) {
      if (verifySkipLogged.get(skip.key) === skip.reason) continue
      verifySkipLogged.set(skip.key, skip.reason)
      warn(`hub launch: epic verify ${skip.key} skipped: ${skip.reason}`)
    }
    for (const pick of pickEpicVerifies(inputOf(first))) {
      const outcome = await run({
        what: `epic verify ${pick.key}`,
        key: pick.key,
        op: 'verify',
        claim: { subject: pick.key, kind: 'launch', instance: `verify:${pick.wait}` },
        before: () => record({ threadId: pick.key, rule: 'epic-verify', key: pick.wait, value: null }),
        spends: () => true,
        stillPicked: (d) => pickEpicVerifies(inputOf(d)).some((p) => p.key === pick.key && p.wait === pick.wait),
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(pick.key)
    }
  }

  /** docketship#3583: a story with no thread whose stored brief breaks the Recommendation rule gets one `thread-on-this` thread that rewrites it; the `brief-rewrite` record (keyed by the brief) spends the try. */
  async function briefRewrites(out: string[]): Promise<void> {
    const picksOf = (d: LaunchInputs): BriefRewritePick[] => briefRewritePicks(d, slots(d))
    const first = await core.fresh()
    if (first === null) return
    for (const pick of reuse('brief-rewrite', first, picksOf)) {
      const outcome = await run({
        what: `brief rewrite ${pick.key}`,
        key: pick.key,
        op: 'thread-on-this',
        flags: { text: rewriteInstruction(pick.key, pick.problems, briefCommand()) },
        claim: { subject: pick.key, kind: 'launch', instance: `brief-rewrite:${pick.fingerprint}` },
        before: () => record({ threadId: pick.key, rule: 'brief-rewrite', key: pick.fingerprint, value: null }),
        spends: () => true,
        stillPicked: (d) => picksOf(d).some((p) => p.key === pick.key && p.fingerprint === pick.fingerprint),
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(pick.key)
    }
  }

  /** reqts/parked-answer-pass.md: an idle story whose parked question is not owner-only gets one Answer launch per question; the `parked-answer` record (keyed by the question's fingerprint) spends the try. */
  async function parkedAnswers(out: string[]): Promise<void> {
    const picksOf = (d: LaunchInputs): ParkedAnswerPick[] => parkedAnswerPicks(d, slots(d))
    const first = await core.fresh()
    if (first === null) return
    for (const pick of reuse('parked-answer', first, picksOf)) {
      const outcome = await run({
        what: `parked answer ${pick.key}`,
        key: pick.key,
        op: 'answer-with-text',
        flags: { text: PARKED_ANSWER_TEXT },
        claim: { subject: pick.key, kind: 'launch', instance: `parked-answer:${pick.fingerprint}` },
        before: () => record({ threadId: pick.key, rule: 'parked-answer', key: pick.fingerprint, value: 'launched' }),
        spends: () => true,
        stillPicked: (d) => picksOf(d).some((p) => p.key === pick.key && p.fingerprint === pick.fingerprint),
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(pick.key)
    }
  }

  /** reqts/adopt-orphan-issues.md: an idle issue no open epic lists gets one `thread-on-this` thread that files it under an epic; the `adopt-orphan` record (keyed by the pick's group) spends the group's try. */
  async function adoptOrphans(out: string[]): Promise<void> {
    const picksOf = (d: LaunchInputs): AdoptOrphanPick[] => adoptOrphanPicks(d, slots(d))
    const first = await core.fresh()
    if (first === null) return
    for (const pick of reuse('adopt-orphan', first, picksOf)) {
      const outcome = await run({
        what: `adopt orphan ${pick.key}`,
        key: pick.key,
        op: 'thread-on-this',
        flags: { text: adoptOrphanText(pick) },
        claim: { subject: pick.key, kind: 'launch', instance: 'adopt-orphan' },
        before: () => record({ threadId: pick.key, rule: 'adopt-orphan', key: pick.group, value: 'launched' }),
        spends: () => true,
        stillPicked: (d) => picksOf(d).some((p) => p.key === pick.key && p.parent === pick.parent),
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(pick.key)
    }
  }

  /** reqts/no-invented-pick.md: an idle story whose answer card has no recommendation gets one launch per question that asks a thread to write it; the `recommendation-write` record (keyed by the question's fingerprint) spends the try. */
  async function recommendationWrites(out: string[]): Promise<void> {
    const picksOf = (d: LaunchInputs): RecommendationWritePick[] => recommendationWritePicks(d, slots(d))
    const first = await core.fresh()
    if (first === null) return
    for (const pick of reuse('recommendation-write', first, picksOf)) {
      const outcome = await run({
        what: `recommendation write ${pick.key}`,
        key: pick.key,
        op: 'answer-with-text',
        flags: { text: RECOMMENDATION_WRITE_TEXT },
        claim: { subject: pick.key, kind: 'launch', instance: `recommendation-write:${pick.fingerprint}` },
        before: () => record({ threadId: pick.key, rule: 'recommendation-write', key: pick.fingerprint, value: 'launched' }),
        spends: () => true,
        stillPicked: (d) => picksOf(d).some((p) => p.key === pick.key && p.fingerprint === pick.fingerprint),
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(pick.key)
    }
  }

  /** docketship#839: a stuck story run gets one retry before any new Start; the `retry` record is the cap. */
  async function retry(out: string[]): Promise<void> {
    const picksOf = (d: LaunchInputs): RetryPick[] => retryPicks(d, slots(d))
    const first = await core.fresh()
    if (first === null) return
    for (const pick of reuse('retry', first, picksOf)) {
      const { key } = pick
      // A stalled run is still bound and running; stopping it first turns the row into an ended one that offers Start new.
      if (pick.stopFirst) {
        if (!(await holds())) return
        const d = await core.fresh()
        if (d === null || !picksOf(d).some((p) => p.key === key && p.op === pick.op)) continue
        try {
          await options.stop?.(key)
        } catch (error) {
          warn(`hub launch: retry ${key}: the stalled run was not stopped: ${message(error)}`)
          continue
        }
        await options.sources.settle()
      }
      const stuckId = ((): string => {
        const row = first.allRows.find((r) => r.key === key)
        return stuckThreadId(row === undefined ? null : stuckOf(row.state), key)
      })()
      const outcome = await run({
        what: `retry ${key}`,
        key,
        op: pick.op,
        ...(pick.brief === undefined ? {} : { flags: { text: pick.brief } }),
        claim: { subject: key, kind: 'launch', instance: `retry:${stuckId}` },
        // The record is written before the send: a crash or a throw counts the retry as spent.
        before: () => record({ threadId: stuckId, rule: 'retry', key, value: null }),
        spends: () => true,
        failed: () => record({ threadId: key, rule: 'retry', key, value: 'failed' }),
        stillPicked: (d) => picksOf(d).some((p) => p.key === key && p.op === pick.op),
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(key)
    }
  }

  /** docketship#1045: a launch T3 refused on a disabled provider instance gets one sweep retry, after T3 accepts a launch. */
  async function configRetry(out: string[]): Promise<void> {
    const picksOf = (d: LaunchInputs) => configRetryPicks(d, slots(d))
    const first = await core.fresh()
    if (first === null) return
    for (const pick of reuse('config-retry', first, picksOf)) {
      const { key } = pick
      const outcome = await run({
        what: `config retry ${key}`,
        key,
        op: 'retry',
        before: () => record({ threadId: pick.threadId, rule: 'config-retry', key, value: null }),
        spends: () => true,
        failed: () => record({ threadId: pick.threadId, rule: 'config-retry', key, value: 'failed' }),
        stillPicked: (d) => picksOf(d).some((p) => p.key === key && p.threadId === pick.threadId),
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(key)
    }
  }

  /**
   * reqts/internal-error-retry.md: a launch that failed with an `internal` error retries once, 10 minutes after the failure, on the same build. The `internal-retry` record is the once-only stop and is written
   * before the send. A `pr:` row's retry is its Fix on the current head sha, so the `fix` record the Fix rule writes goes in too, and a spent Fix cap still bounds the head.
   */
  async function internalRetry(out: string[]): Promise<void> {
    const picksOf = (d: LaunchInputs) => internalRetryPicks(d, slots(d))
    const first = await core.fresh()
    if (first === null) return
    for (const pick of reuse('internal-retry', first, picksOf)) {
      const { key, headSha } = pick
      const outcome = await run({
        what: `internal retry ${key}`,
        key,
        op: 'retry',
        claim: { subject: key, kind: 'fix', instance: `${headSha}:internal-retry` },
        before: async (d) => {
          await record({ threadId: pick.threadId, rule: INTERNAL_RETRY_RULE, key, value: null })
          await recordFixLaunch(d, key, headSha, null)
        },
        spends: () => true,
        failed: () => record({ threadId: pick.threadId, rule: INTERNAL_RETRY_RULE, key, value: 'failed' }),
        stillPicked: (d) => picksOf(d).some((p) => p.key === key && p.threadId === pick.threadId),
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(key)
    }
  }

  /**
   * docketship#4984: a Review launch on a red PR row that T3 never listed (`failed: not-listed`) is retried once, 30 minutes after the failure, as a Retry: the launcher keeps the launch's thread id, command id and machine,
   * so a thread that landed late comes back as the same thread. docketship#5521: one that failed `internal` is retried once per head sha, 10 minutes after the failure.
   * The `review-relaunch` record is the once-only stop and is written before the send; a Review launch writes no `fix` record.
   */
  async function reviewRelaunch(out: string[]): Promise<void> {
    const picksOf = (d: LaunchInputs) => reviewRelaunchPicks(d, slots(d))
    const first = await core.fresh()
    if (first === null) return
    for (const pick of reuse('review-relaunch', first, picksOf)) {
      const { key, threadId, recordKey } = pick
      const outcome = await run({
        what: `review relaunch ${key}`,
        key,
        op: 'retry',
        before: () => record({ threadId: key, rule: REVIEW_RELAUNCH_RULE, key: recordKey, value: null }),
        spends: () => true,
        failed: () => record({ threadId: key, rule: REVIEW_RELAUNCH_RULE, key: recordKey, value: 'failed' }),
        stillPicked: (d) => picksOf(d).some((p) => p.key === key && p.threadId === threadId),
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(key)
    }
  }

  /**
   * docketship#4067: a Fix run that failed in an API outage retries once, 30 minutes after it. The `outage-retry` record is the once-only stop and is written before the send; the retry is the Fix on the
   * current head sha, so the `fix` record the Fix rule writes goes in too, and a spent Fix cap still bounds the head.
   */
  async function outageRetry(out: string[]): Promise<void> {
    const picksOf = (d: LaunchInputs) => outageRetryPicks(d, slots(d))
    const first = await core.fresh()
    if (first === null) return
    for (const pick of reuse('outage-retry', first, picksOf)) {
      const { key, headSha } = pick
      const outcome = await run({
        what: `outage retry ${key}`,
        key,
        // An API-outage failure ended a launched run (`work.kind === 'ended'`), so the PR row offers `start-new` (which maps to Fix), not `retry` (failed launch only).
        op: 'start-new',
        claim: { subject: key, kind: 'fix', instance: `${headSha}:outage-retry` },
        before: async (d) => {
          await record({ threadId: pick.threadId, rule: OUTAGE_RETRY_RULE, key, value: null })
          await recordFixLaunch(d, key, headSha, null)
        },
        spends: () => true,
        failed: () => record({ threadId: pick.threadId, rule: OUTAGE_RETRY_RULE, key, value: 'failed' }),
        stillPicked: (d) => picksOf(d).some((p) => p.key === key && p.threadId === pick.threadId),
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(key)
    }
  }

  /** How long an agent's "not clear" answer for a thread stands before the hub asks again. */
  const WORKTREE_RECHECK_MS = 60_000
  const notClearAt = new Map<string, number>()

  /**
   * docketship#2315: the thread ids of the failed `worktree` launches (those a row shows as its failed work) whose path the agent reports clear. A record that names no option, an agent that does not serve
   * the command, or an answer that fails leaves the thread out, so the row stays with the owner. A "not clear" answer stands for a minute, so a pass every few seconds sends the agent one command a minute.
   */
  async function clearedWorktrees(d: LaunchInputs, probe: NonNullable<NonNullable<LaunchRunnerOptions['probes']>['worktreeClear']>): Promise<Set<string>> {
    const clear = new Set<string>()
    const nowMs = options.now().getTime()
    for (const row of d.rows) {
      if (row.kind !== 'story' || row.state.kind !== 'busy' || row.state.work.kind !== 'failed' || row.state.work.why !== 'worktree') continue
      const { threadId } = row.state.work.launch
      const launch = d.launches.find((l) => l.threadId === threadId)
      const failed = launch === undefined || launch.errorCode !== 'worktree' || launch.dismissedAt !== null ? null : worktreeProbeOf(launch)
      if (failed === null) continue
      const heldBack = notClearAt.get(threadId)
      if (heldBack !== undefined && nowMs - heldBack < WORKTREE_RECHECK_MS) continue
      try {
        if (await probe(failed)) clear.add(threadId)
        else notClearAt.set(threadId, nowMs)
      } catch (error) {
        notClearAt.set(threadId, nowMs)
        warn(`hub launch: worktree probe for ${row.key} failed: ${message(error)}`)
      }
    }
    return clear
  }

  /**
   * docketship#1932: a failed launch whose cause no longer holds retries once more. The hub reads the probes it has: the provider list in its launch config, whether an agent is connected to
   * resolve the project (docketship#2288), and since docketship#2315 the agent's answer on a failed launch's worktree path and the hub's own build id against the one a shared `internal` failure records.
   * A record without the input (no option in a `worktree` record's args, no build id in an `internal` one) stays with the owner.
   */
  async function causeCleared(out: string[]): Promise<void> {
    if (options.probes === undefined) return
    const { worktreeClear, ...rest } = options.probes
    const first = await core.fresh()
    if (first === null) return
    const cleared = worktreeClear === undefined ? new Set<string>() : await clearedWorktrees(first, worktreeClear)
    const probes: LaunchProbes = { ...rest, worktreeClear: cleared }
    const picksOf = (d: LaunchInputs) => causeClearedPicks(d, slots(d), probes)
    for (const pick of picksOf(first)) {
      const { key } = pick
      if (!(await holds())) return
      const d = await core.fresh()
      if (d === null || !picksOf(d).some((p) => p.key === key && p.threadId === pick.threadId && p.cause === pick.cause)) continue
      try {
        await options.admits?.(key, 'retry')
      } catch (error) {
        warn(`hub launch: cause-cleared retry ${key} not launched: ${message(error)}`)
        continue
      }
      let thrown: unknown = null
      let launched = false
      const outcome = await heal(d, { subject: key, invariant: CAUSE_CLEARED_INVARIANT, cause: pick.cause }, async () => {
        try {
          launched = !(await options.launch(key, 'retry')).queued
        } catch (error) {
          thrown = error
          throw error
        }
      })
      if (outcome === 'failed') warn(`hub launch: cause-cleared retry ${key} failed: ${message(thrown)}`)
      if (outcome === 'repaired' && launched) {
        core.launched(key)
        out.push(key)
      }
    }
  }

  /** docketship#1609: a thread whose worktree is gone gets one restore before its row asks the owner. The `restore` record is the cap, written before the agent runs; a failure adds a record whose value carries the reason. */
  async function restore(): Promise<void> {
    if (options.restore === undefined) return
    const picksOf = (d: LaunchInputs) => restorePicks(d, options.sources.disabledRepos())
    const first = await core.fresh()
    if (first === null) return
    for (const pick of reuse('restore', first, picksOf, [options.sources.disabledRepos().join(',')])) {
      if (!(await holds())) return
      const d = await core.fresh()
      if (d === null || !picksOf(d).some((p) => p.threadId === pick.threadId)) continue
      await record({ threadId: pick.threadId, rule: 'restore', key: pick.key, value: null })
      try {
        await options.restore(pick.key)
      } catch (error) {
        warn(`hub launch: restore ${pick.key} failed: ${message(error)}`)
        await record({ threadId: pick.threadId, rule: 'restore', key: pick.key, value: restoreFailedValue(message(error)) })
      }
      await options.sources.settle()
    }
  }

  /** The park of a story the rules hand on with a question: its `## Parked` bullet and the `needs-decision` label. */
  async function park(story: string, question: ParkQuestion, what: string): Promise<void> {
    if (options.parkStory === undefined) return
    try {
      await options.parkStory(story as SubjectKey, question)
    } catch (error) {
      warn(`hub launch: ${what}: could not park ${story}: ${message(error)}`)
    }
  }

  /** docketship#838: a repo's cleanup thread goes after the retries and before ready stories, so a story it fixes can start on a later pass; it takes a slot like a Start. */
  async function cleanup(out: string[]): Promise<void> {
    const picksOf = (d: LaunchInputs) => {
      const records = d.launches.filter((l) => l.kind === 'cleanup')
      const threadOf = new Map(d.threads.map((t) => [t.threadId, t]))
      const covers = cleanupCoversOf(records, (id) => threadOf.get(id)?.updatedAt, d.at)
      const cleanupThreads = new Set(records.map((l) => l.threadId))
      const s = slots(d)
      return pickCleanups({ slotBudget: s.slotBudget, rows: d.rows, issues: d.github.issues, policyOf: s.policyOf, maxThreads: s.cap, queued: s.queued, launches: d.launches, now: d.at, isCleanupThread: (threadId) => cleanupThreads.has(threadId), coversOf: (key) => covers.get(key) ?? [], ...reachableRunning(d) })
    }
    const first = await core.fresh()
    if (first === null) return
    for (const pick of reuse('cleanup', first, picksOf)) {
      const revision = first.github.issues.find((i) => i.key.toLowerCase() === pick.subject.toLowerCase())?.updatedAt ?? 'unknown'
      const outcome = await run({
        what: `cleanup ${pick.subject}`,
        key: pick.subject,
        op: 'cleanup',
        flags: { cleanup: pick.rows },
        claim: { subject: pick.subject, kind: 'launch', instance: `cleanup:${revision}` },
        spends: () => false,
        stillPicked: (d) => picksOf(d).some((p) => p.repo.toLowerCase() === pick.repo.toLowerCase() && p.subject === pick.subject),
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(pick.subject)
    }
  }

  /** docketship#3811: how long a dirty answer on one branch's worktree stands before the hub asks again; a thread that was dirty a minute ago may have committed since. */
  const WORKTREE_DIRTY_RECHECK_MS = 60_000
  /** docketship#5328: how long a clean answer stands while the PR's head sha and the threads on its branch are the same. A thread's later edit is caught by `prepareWorktree`, which refuses the launch. */
  const WORKTREE_CLEAN_RECHECK_MS = 10 * 60_000
  const dirtyAnswers = new Map<string, { at: number; dirty: boolean; headSha: string | null; threads: string }>()
  /** The red PRs whose head branch a live thread holds with uncommitted edits, as the last `refreshHeldWorktrees` read them. */
  let heldPrs: ReadonlySet<string> = new Set<string>()

  /**
   * docketship#3811: the Fix pick skips a red PR whose worktree a live thread holds with uncommitted edits, since the launch would be refused and the refusal spends the head sha. The hub knows the live
   * threads and their branches; the agent that holds the checkout reads `git status` (`worktrees-dirty`). Only a PR in `prs` with a live thread on its head branch is asked about.
   * docketship#5328: the PRs of one repo whose answer is not standing go to the agent in one command, so a pass sends at most one command per repo. A dirty answer stands for a minute; a clean answer stands for 10
   * minutes while the PR's head sha and the threads on its branch are unchanged. No probe, or one that rejects, reads the worktree as not held: `prepareWorktree` stays the backstop that refuses the launch.
   * Returns the keys of the PRs whose worktree is dirty.
   */
  async function dirtyWorktreesOf(d: LaunchInputs, prs: readonly PrSnapshot[]): Promise<ReadonlySet<string>> {
    const held = new Set<string>()
    const probe = options.probes?.worktreesDirty
    if (probe === undefined) return held
    const nowMs = options.now().getTime()
    const stale = new Map<string, PrSnapshot[]>()
    const standing = (pr: PrSnapshot, threads: string, known: { at: number; dirty: boolean; headSha: string | null; threads: string } | undefined): boolean =>
      known !== undefined && (known.dirty ? nowMs - known.at < WORKTREE_DIRTY_RECHECK_MS : nowMs - known.at < WORKTREE_CLEAN_RECHECK_MS && known.headSha === pr.headSha && known.threads === threads)
    const threadsOn = new Map<string, string>()
    for (const pr of prs) {
      const live = d.threads.filter((t) => t.settledAt === null && t.archivedAt === null && t.deletedAt === null && t.relationshipToParent !== 'subagent' && t.branch === pr.headRef)
      if (live.length === 0) continue
      const asked = `${pr.repo}@${pr.headRef}`
      const threads = live.map((t) => t.threadId).sort().join(',')
      threadsOn.set(pr.key, threads)
      const known = dirtyAnswers.get(asked)
      if (standing(pr, threads, known)) {
        if (known?.dirty === true) held.add(pr.key)
        continue
      }
      stale.set(pr.repo, [...(stale.get(pr.repo) ?? []), pr])
    }
    for (const [repo, asking] of stale) {
      let dirtyBranches: ReadonlySet<string>
      try {
        dirtyBranches = new Set(await probe({ repo, branches: [...new Set(asking.map((pr) => pr.headRef))] }))
      } catch (error) {
        warn(`hub launch: worktree probe for ${asking.map((pr) => pr.key).join(', ')} failed: ${message(error)}`)
        continue
      }
      for (const pr of asking) {
        const dirty = dirtyBranches.has(pr.headRef)
        dirtyAnswers.set(`${pr.repo}@${pr.headRef}`, { at: nowMs, dirty, headSha: pr.headSha, threads: threadsOn.get(pr.key) ?? '' })
        if (dirty) held.add(pr.key)
      }
    }
    return held
  }

  /** docketship#3811: the Fix scan's read of the red or conflicting PRs whose worktree is held. */
  async function refreshHeldWorktrees(d: LaunchInputs): Promise<void> {
    heldPrs = await dirtyWorktreesOf(d, redOrConflictingPrs(d.github.prs, (repo) => d.policy.repos[repo]))
  }

  const heldKey = (): string => [...heldPrs].sort().join(',')
  /** The Fix decisions of `d` as last computed while nothing they read has changed (docketship#155); the held PRs are part of what they read. */
  const fixDecisionsReused = (d: LaunchInputs): ReturnType<typeof fixDecisionsOf> => reuse('fix-decisions', d, (x) => fixDecisionsOf(fixInputOf(x)), [heldKey()])
  const fixInputOf = (d: LaunchInputs): FixInput => ({ ...fixInput(d, slots(d)), ...(heldPrs.size === 0 ? {} : { worktreeHeld: (pr: PrSnapshot) => heldPrs.has(pr.key) }) })

  /** docketship#888, #1606, #1074: the records and labels that park a story, and docketship#823: one Fix launch per red head sha. */
  async function fixes(out: string[]): Promise<void> {
    const first = await core.fresh()
    if (first === null) return
    await refreshHeldWorktrees(first)
    // docketship#2907: the exhaustions and the deferrals come from one scan of `first`, which neither loop changes.
    const decided = fixDecisionsReused(first)
    // A PR that already had its 3 CI threads and is red on a new head sha gets no fourth. docketship#4117: the closing stories get no label; the PR's own row shows the spent Fix.
    for (const exhausted of decided.exhausted) {
      if (!(await holds())) return
      await record({ threadId: exhausted.key, rule: 'fix-exhausted', key: exhausted.headSha, value: exhausted.baseSha ?? null })
    }
    // docketship#1606: a conflict Fix waits for an overlapping sibling's auto-merge. The record stamps the first deferral.
    for (const deferral of decided.deferred) {
      if (!(await holds())) return
      await record({ threadId: deferral.key, rule: 'fix-deferred', key: deferral.headSha, value: null })
    }
    // docketship#1074: a thread woken three times in a row on one progress fingerprint made no progress; its story moves to the owner with `needs-decision`.
    for (const repeat of pickWakeRepeats({ automation: first.ledger.automation, prs: first.github.prs, issues: first.github.issues })) {
      if (!(await holds())) return
      await record({ threadId: repeat.threadId, rule: 'wake-parked', key: repeat.fingerprint, value: repeat.story })
      await park(repeat.story, wakeRepeatQuestion(repeat), `wake repeat ${repeat.story}`)
    }
    await options.sources.settle()
    await sendFixes(out, (pick) => pick.exhaustedBase === undefined)
  }

  /** Sends the Fix picks `wanted` names. docketship#4679: the extra Fixes of exhausted PRs go in a call of their own after the no-push retries, so they take only the slots those leave. */
  async function sendFixes(out: string[], wanted: (pick: FixPick) => boolean): Promise<void> {
    const picksOf = (d: LaunchInputs): FixPick[] => fixDecisionsOf(fixInputOf(d)).picks.filter(wanted)
    const base = await core.fresh()
    if (base === null) return
    for (const pick of fixDecisionsReused(base).picks.filter(wanted)) {
      const { key } = pick
      const attemptMs = options.now().getTime()
      // docketship#1686: a config fault (T3 refused, unreachable, no project) is read from the launch record the verb wrote.
      const faultOf = () => failureCodeSince(options.sources.ledger().launches, key, 'fix', attemptMs)
      const outcome = await run({
        what: `fix ${key}`,
        key,
        op: 'fix',
        // docketship#4781, #4807: the relaunch of an escalated Fix whose launch ran no thread goes out as the escalated Fix did, on the escalation model with its brief.
        flags: { unsettled: pick.unsettled, ...(pick.escalated === true ? { escalation: fixEscalation(base.threads, base.fixRecordsOf ?? base.ledger.automation).brief(key, pick.headSha) } : {}) },
        // docketship#1967: a relaunch claims its own instance, and a conflict-only relaunch another (docketship#4323); the `fix-relaunch` record, written before the send, is the stop for each.
        // docketship#4679: the extra Fix of an exhausted PR claims one instance per head and base tip, so a head that had a Fix can have another once the base moves.
        claim: { subject: key, kind: 'fix', instance: pick.exhaustedBase !== undefined ? `${pick.headSha}:exhausted:${pick.exhaustedBase}` : pick.escalated === true ? `${pick.headSha}:escalated:relaunch` : pick.relaunch ? `${pick.headSha}:relaunch${pick.conflictOnly ? ':conflict' : ''}` : pick.headSha },
        before: async (d) => {
          if (pick.relaunch) await record({ threadId: key, rule: 'fix-relaunch', key: pick.headSha, value: pick.escalated === true ? FIX_ESCALATED_RELAUNCH : null })
          await recordFixLaunch(d, key, pick.headSha, pick.conflictOnly ? FIX_CONFLICT_ONLY : null)
        },
        spends: () => !isConfigFault(faultOf()),
        failed: () => record({ threadId: key, rule: 'fix', key: pick.headSha, value: failedValue(faultOf()) }),
        stillPicked: (d) => picksOf(d).some((p) => p.key === key && p.headSha === pick.headSha && p.unsettled === pick.unsettled && p.relaunch === pick.relaunch && p.escalated === pick.escalated && p.exhaustedBase === pick.exhaustedBase),
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(key)
    }
  }

  /**
   * A red PR whose Fix thread settled with no push gets one more attempt before its row waits on the owner (`src/launch/fix-retry.ts`). A checks-only head has its failed CI jobs rerun once per head sha
   * (`fix-rerun` record). A conflicting head gets one more Fix once its base branch's head differs from the one the Fix launched on (`fix-noop-base`, written at the launch, or on the first pass after the Fix settled when the launch wrote none;
   * `fix-base-retry` spends the one launch). Every hold and cap of a Fix applies, since `pickFixRetries` is the Fix scan over the rows the spent head sha skipped.
   */
  async function fixRetries(out: string[]): Promise<void> {
    const first = await core.fresh()
    if (first === null) return
    await refreshHeldWorktrees(first)
    const noPushOf = (d: LaunchInputs) => fixSettledNoPush(d.threads, d.fixRecordsOf ?? d.ledger.automation)
    const picksOf = (d: LaunchInputs) =>
      pickFixRetries(fixInputOf(d), fixRetryReader(d.threads, d.fixRecordsOf ?? d.ledger.automation, d.github.envs)).filter((pick) => pick.retry.kind !== 'rerun' || options.ciRerun !== undefined)
    // A conflicting head whose Fix launch recorded no base head: the one it sits on now, so a later pass can tell that the base moved.
    const sights = pickBaseSights({ rows: first.rows, prs: first.github.prs, envs: first.github.envs, settledNoPush: noPushOf(first), automation: first.ledger.automation, ...(first.fixRecordsOf === undefined ? {} : { recordsOf: first.fixRecordsOf }) })
    for (const sight of sights) {
      if (!(await holds())) return
      await record({ threadId: sight.key, rule: 'fix-noop-base', key: sight.headSha, value: sight.baseSha })
    }
    if (sights.length > 0) await options.sources.settle()
    const base = await core.fresh()
    if (base === null) return
    for (const pick of reuse('fix-retry', base, picksOf, [heldKey()])) {
      const { key, headSha, retry } = pick
      const stillPicked = (d: LaunchInputs): boolean => picksOf(d).some((p) => p.key === key && p.headSha === headSha && p.retry.kind === retry.kind)
      if (retry.kind === 'rerun') {
        if (!(await holds())) return
        const d = await core.fresh()
        const repo = d?.github.prs.find((pr) => pr.key === key)?.repo
        if (d === null || repo === undefined || !stillPicked(d)) continue
        const claim = await options.effects.claim({ subject: key, kind: 'check', instance: `rerun:${headSha}` })
        if (!claim.claimed) {
          warn(`hub launch: ci rerun ${key} not run: ${claim.detail}`)
          continue
        }
        // The record is written before the call: a crash or a throw counts the rerun as spent.
        await record({ threadId: key, rule: 'fix-rerun', key: headSha, value: null })
        try {
          await options.ciRerun?.rerunFailed(repo, headSha)
          await options.effects.confirm(claim.claim, { done: iso() })
        } catch (error) {
          warn(`hub launch: ci rerun ${key} failed: ${message(error)}`)
          await record({ threadId: key, rule: 'fix-rerun', key: headSha, value: 'failed' })
        }
        continue
      }
      if (retry.kind === 'escalate') {
        // docketship#3835: the first Fix and its retry both ended with no push. One more Fix runs on the escalation model, briefed with both endings; its `fix-escalated` record is the once-per-head-sha stop.
        const briefing = fixEscalation(base.threads, base.fixRecordsOf ?? base.ledger.automation).brief(key, headSha)
        const escalated = await run({
          what: `fix escalate ${key}`,
          key,
          op: 'fix',
          flags: { unsettled: pick.unsettled, escalation: briefing },
          claim: { subject: key, kind: 'fix', instance: `${headSha}:escalated` },
          before: () => record({ threadId: key, rule: 'fix-escalated', key: headSha, value: null }),
          spends: () => true,
          stillPicked,
        })
        if (escalated === 'stop') return
        if (escalated === 'launched') out.push(key)
        continue
      }
      const outcome = await run({
        what: `fix retry ${key}`,
        key,
        op: 'fix',
        flags: { unsettled: pick.unsettled },
        claim: { subject: key, kind: 'fix', instance: `${headSha}:base:${retry.baseSha}` },
        // Written after admission and before the send: a crash or a throw counts the retry as spent.
        before: () => record({ threadId: key, rule: 'fix-base-retry', key: headSha, value: retry.baseSha }),
        spends: () => true,
        stillPicked,
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(key)
    }
  }

  /**
   * docketship#3844: a check that failed on open PRs while `develop` was red, and passes on `develop` now, gets each such PR brought up to date with its base, once per (PR, develop sha). The hub records its
   * sightings of develop red and green first (`develop-red`, `develop-green`), since the snapshot holds only the rollup. The `stale-red-update` record is written before the call: a throw counts the update as spent.
   */
  async function staleReds(): Promise<void> {
    if (options.prUpdate === undefined) return
    const first = await core.fresh()
    if (first === null) return
    for (const sight of developSights(first.github.envs, first.ledger.automation)) {
      if (!(await holds())) return
      await record({ threadId: sight.repo, rule: sight.kind === 'red' ? DEVELOP_RED_RULE : DEVELOP_GREEN_RULE, key: WATCHED_BRANCH, value: null })
    }
    await options.sources.settle()
    const base = await core.fresh()
    if (base === null) return
    const picksOf = (d: LaunchInputs) => pickStaleReds(staleRedInput(d, slots(d)))
    for (const pick of reuse('stale-red', base, picksOf)) {
      if (!(await holds())) return
      const d = await core.fresh()
      if (d === null || !picksOf(d).some((p) => p.key === pick.key && p.headSha === pick.headSha && p.developSha === pick.developSha)) continue
      const claim = await options.effects.claim({ subject: pick.key, kind: 'check', instance: `update-branch:${pick.developSha}` })
      if (!claim.claimed) {
        warn(`hub launch: update-branch ${pick.key} not run: ${claim.detail}`)
        continue
      }
      await record({ threadId: pick.key, rule: STALE_RED_RULE, key: pick.developSha, value: pick.headSha })
      try {
        await options.prUpdate.updateBranch(pick.repo, pick.number, pick.headSha)
        await options.effects.confirm(claim.claim, { done: iso() })
      } catch (error) {
        warn(`hub launch: update-branch ${pick.key} failed: ${message(error)}`)
        await record({ threadId: pick.key, rule: STALE_RED_RULE, key: pick.developSha, value: 'failed' })
      }
    }
  }

  /** docketship#2349: a green PR in a repo with `afterPr: ai-review` gets one review thread per head sha. The `ai-review` record is written before the send, so a launch that throws still spends the sha. */
  async function aiReviews(out: string[]): Promise<void> {
    const first = await core.fresh()
    if (first === null) return
    const picksOf = (d: LaunchInputs) => pickAiReviews(aiReviewInput(d, slots(d)))
    for (const pick of reuse('ai-review', first, picksOf)) {
      const { key, headSha } = pick
      const outcome = await run({
        what: `ai-review ${key}`,
        key,
        op: 'review',
        claim: { subject: key, kind: 'launch', instance: `ai-review:${headSha}` },
        before: () => record({ threadId: key, rule: 'ai-review', key: headSha, value: null }),
        spends: () => true,
        stillPicked: (d) => picksOf(d).some((p) => p.key === key && p.headSha === headSha),
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(key)
    }
  }

  /** docketship#4303: a red PR whose failing checks are process checks that include `moscow-review` gets one review thread per head sha. The `moscow-review` record is written before the send, so a launch that throws still spends the sha. */
  async function moscowReviews(out: string[]): Promise<void> {
    const first = await core.fresh()
    if (first === null) return
    const picksOf = (d: LaunchInputs) => pickMoscowReviews(moscowReviewInput(d, slots(d)))
    for (const pick of reuse('moscow-review', first, picksOf)) {
      const { key, headSha } = pick
      const outcome = await run({
        what: `moscow-review ${key}`,
        key,
        op: 'review',
        claim: { subject: key, kind: 'launch', instance: `moscow-review:${headSha}` },
        before: () => record({ threadId: key, rule: MOSCOW_REVIEW_RULE, key: headSha, value: null }),
        spends: () => true,
        stillPicked: (d) => picksOf(d).some((p) => p.key === key && p.headSha === headSha),
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(key)
    }
  }

  /**
   * docketship#5182: a head whose review thread (one the hub started, `pickMoscowStatuses`) reports no open Must or Should gets the `moscow-review` success status from the hub. The record is written after the
   * attempt, with value `success` or `failed`, and either value spends the head: a refusal (the installation may lack `statuses: write`) is warned once and not retried, so a head never loops on a 403. The
   * comment stays as the record; no status reads its wording.
   */
  async function moscowStatuses(): Promise<void> {
    const writeStatus = options.postMergeGh?.commitStatus
    if (writeStatus === undefined) return
    const d = await core.fresh()
    if (d === null) return
    for (const pick of pickMoscowStatuses({ prs: d.github.prs, automation: d.ledger.automation, launches: d.launches, threads: d.threads })) {
      if (!(await holds())) return
      let value = 'success'
      try {
        await writeStatus(pick.repo, pick.headSha, { state: 'success', context: MOSCOW_STATUS_CONTEXT, description: pick.description })
      } catch (error) {
        value = 'failed'
        warn(`hub launch: the moscow-review status of ${pick.key} at ${pick.headSha} was not written: ${message(error)}`)
      }
      await record({ threadId: pick.key, rule: MOSCOW_STATUS_RULE, key: pick.headSha, value })
    }
  }

  /** docketship#2433: a green PR in an `ai-review` repo whose review at the head sha has required findings open gets one Fix thread per head sha, up to three per PR. The `ai-fix` record is written before the send, so a launch that throws still spends the sha. */
  async function aiFixes(out: string[]): Promise<void> {
    const first = await core.fresh()
    if (first === null) return
    // docketship#3904: ask about the PRs this pass would pick, so a launch the agent would refuse never spends the head sha.
    const held = await dirtyWorktreesOf(first, reuse('ai-fix-candidates', first, (d) => pickAiFixes(aiFixInput(d, slots(d)))).flatMap((pick) => first.github.prs.filter((pr) => pr.key === pick.key)))
    const picksOf = (d: LaunchInputs) => pickAiFixes({ ...aiFixInput(d, slots(d)), ...(held.size === 0 ? {} : { worktreeHeld: (pr: PrSnapshot) => held.has(pr.key) }) })
    for (const pick of reuse('ai-fix', first, picksOf, [[...held].sort().join(',')])) {
      const { key, headSha } = pick
      const outcome = await run({
        what: `ai-fix ${key}`,
        key,
        op: 'fix',
        claim: { subject: key, kind: 'fix', instance: `ai-fix:${headSha}` },
        before: () => record({ threadId: key, rule: 'ai-fix', key: headSha, value: null }),
        spends: () => true,
        stillPicked: (d) => picksOf(d).some((p) => p.key === key && p.headSha === headSha),
      })
      if (outcome === 'stop') return
      if (outcome === 'launched') out.push(key)
    }
  }

  /** docketship#3992: asks the hub's collaborator read about each editor; a lookup that rejects reads as not a collaborator, so the sha stays unpicked. No read configured: none confirmed. */
  async function confirmedCollaborators(asks: ReadonlyArray<{ repo: string; login: string }>): Promise<Set<string>> {
    const confirmed = new Set<string>()
    const lookup = options.collaboratorOf
    if (lookup === undefined) return confirmed
    for (const { repo, login } of asks) {
      const key = collaboratorKey(repo, login)
      const held = collaboratorAnswers.get(key)
      const now = options.now().getTime()
      const answer = held !== undefined && now - held.at < COLLABORATOR_TTL_MS ? held.confirmed : await lookup(repo, login).then((ok) => ok, () => false)
      if (held === undefined || now - held.at >= COLLABORATOR_TTL_MS) collaboratorAnswers.set(key, { confirmed: answer, at: now })
      if (answer) confirmed.add(key)
    }
    return confirmed
  }

  /** docketship#1083: a green PR head sha with no `docketship/done-when` status gets one done-check run, on the agent that holds the checkout. */
  async function doneChecks(): Promise<void> {
    const checks = options.checks
    if (checks === undefined) return
    const d = await core.fresh()
    if (d === null) return
    const buildId = options.probes?.buildId
    const pickInput = { prs: d.github.prs, issues: d.github.issues, automation: d.ledger.automation, now: options.now(), policyOf: doneCheckPolicyOf(d, slots(d)), ...(buildId === undefined ? {} : { buildId }) }
    const collaborators = await confirmedCollaborators(doneCheckCollaboratorLookups(pickInput))
    // docketship#4856: a `docketship/done-when` pending for 24 hours runs once more at the same head; the status there is that run's own, so it is no reason to skip.
    type CheckPick = DoneCheckPick & { statusRerun?: string }
    const stale: CheckPick[] = statusRerunPicks(d, slots(d), 'done-check').map((pick) => ({ key: pick.key, repo: pick.repo, number: pick.number, headSha: pick.headSha, rerunAfter: `status:${pick.since}`, statusRerun: pick.status }))
    const due: CheckPick[] = pickDoneChecks({ ...pickInput, collaborators })
    for (const pick of [...due, ...stale.filter((pick) => !due.some((other) => other.key === pick.key))]) {
      if (!(await holds())) return
      const machineId = checks.machineOf(pick.repo)
      if (machineId === undefined) continue
      // docketship#4742: one at a time per agent machine, so a long test command is not run twice beside itself on one machine. A run on another machine does not hold this head back.
      if ([...checksInFlight.values()].includes(machineId)) continue
      if (backoff.waiting(`done-check|${pick.key}|${pick.headSha}`)) continue
      checksInFlight.set(pick.key, machineId)
      let claimed: Awaited<ReturnType<typeof options.effects.claim>>
      try {
        // docketship#3877, docketship#4701, docketship#4331: a rerun after a body edit, or after a build change, runs at a head that already carries `docketship/done-when` (a refusal's pending status, or an earlier run's result), so the status is no reason to skip.
        if (pick.rerunAfter === undefined && pick.rerunBuild === undefined && pick.statusIsEarlier !== true && (await checks.statuses(pick.repo, pick.headSha)).includes(DONE_CHECK_CONTEXT)) {
          // docketship#4702: a run by hand, or one whose reply was lost, posted the status; the record tells the merge lane the head's run finished.
          await record({ threadId: pick.key, rule: 'done-check-finished', key: pick.headSha, value: null })
          checksInFlight.delete(pick.key)
          continue
        }
        // docketship#1071: one done-check per PR head across machines. A rerun claims the head at its body edit, so the first run's claim does not hold it back and a second machine does not repeat it.
        // docketship#4702: so does each run after one that left no result.
        const instance = pick.rerunBuild !== undefined ? `${pick.headSha}@build:${pick.rerunBuild}` : pick.rerunAfter !== undefined ? `${pick.headSha}@${pick.rerunAfter}` : pick.attempt === undefined ? pick.headSha : `${pick.headSha}#${pick.attempt}`
        claimed = await options.effects.claim({ subject: pick.key, kind: 'check', instance })
      } catch (error) {
        checksInFlight.delete(pick.key)
        warn(`hub launch: done-check ${pick.key}: could not read statuses: ${message(error)}`)
        continue
      }
      if (!claimed.claimed) {
        checksInFlight.delete(pick.key)
        warn(`hub launch: done-check ${pick.key} not run: ${claimed.detail}`)
        continue
      }
      const held = claimed.claim
      // Written before the send: a crash or a throw counts the one rerun as spent.
      if (pick.statusRerun !== undefined) await record({ threadId: pick.key, rule: STATUS_RERUN_RULE, key: pick.statusRerun, value: pick.headSha })
      // The run is not awaited, so a long test command does not hold the pass. `run` writes the bridge's `done-check` start record before the send.
      // docketship#2496: a run past its limit counts as failed and frees the slot, so the next green head's check starts on the next pass.
      // docketship#2855: the hub's limit starts before the agent's (that one starts when the command arrives), so when it fires the hub tells the agent to abort the run instead of leaving it to the agent's limit.
      // docketship#4768: the run's records keep the Done-when the pick read, which a later edit of the closing issue is compared with.
      const doneWhen = pick.doneWhen === undefined ? {} : { doneWhen: pick.doneWhen }
      const run = { check: 'done-check', repo: pick.repo, pr: pick.number, sha: pick.headSha, machineId, subject: pick.key, ...doneWhen } as const
      const abort = (): void => void checks.abort?.(run).catch((error: unknown) => warn(`hub launch: done-check ${pick.key} abort failed: ${message(error)}`))
      const release = (): void => void checksInFlight.delete(pick.key)
      void withRunLimit(checks.run(run), options.checkLimitMs ?? DONE_CHECK_LIMIT_MS, abort)
        .then(async () => void (await options.effects.confirm(held, { done: iso() })))
        .catch(async (error: unknown) => {
          // docketship#4856: a stale status's one rerun that did not run is a failed rerun, so its card goes back to the owner at once.
          if (pick.statusRerun !== undefined) await record({ threadId: pick.key, rule: STATUS_RERUN_RULE, key: pick.statusRerun, value: 'failed' }).catch((writeError: unknown) => warn(`hub launch: done-check ${pick.key}: the failed rerun was not recorded: ${message(writeError)}`))
          // An agent that ran nothing (BadRequest, NotFound, Conflict) leaves the sha unspent, so the same pick returns each pass: it waits and warns once. Any other failure warns each time.
          const status = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined
          const ranNothing = status === 400 || status === 404 || status === 409
          const line = `hub launch: done-check ${pick.key} failed: ${message(error)}`
          if (ranNothing) backoff.failed(`done-check|${pick.key}|${pick.headSha}`, message(error), line)
          else warn(line)
          // docketship#3111: these two are store writes; one that rejects (the state store does not answer) is warned here, since the `.then(release, release)` below swallows what rejects before it.
          if (error instanceof RunLimitError) await record({ threadId: pick.key, rule: 'done-check', key: pick.headSha, value: 'failed', ...doneWhen }).catch((writeError: unknown) => warn(`hub launch: done-check ${pick.key}: the failure was not recorded: ${message(writeError)}`))
          if (ranNothing) await options.effects.release(held).catch((releaseError: unknown) => warn(`hub launch: done-check ${pick.key}: the claim was not released: ${message(releaseError)}`))
        })
        .then(release, release)
    }
  }

  /** docketship#4856: any other status pending for 24 hours has the workflow run that posted it run again once (`status-rerun` record, written before the send). The head sha stays, so the PR gets no new Fix runs. */
  async function statusReruns(): Promise<void> {
    const writes = options.stuckWrites
    if (writes === undefined) return
    const picksOf = (d: LaunchInputs): StatusRerunPick[] => statusRerunPicks(d, slots(d), 'runs')
    const first = await core.fresh()
    if (first === null) return
    for (const pick of reuse('status-rerun', first, picksOf)) {
      if (!(await holds())) return
      const d = await core.fresh()
      if (d === null || !picksOf(d).some((p) => p.key === pick.key && p.headSha === pick.headSha && p.status === pick.status)) continue
      const claim = await options.effects.claim({ subject: pick.key, kind: 'check', instance: `status:${pick.headSha}:${pick.status}` })
      if (!claim.claimed) {
        warn(`hub launch: status rerun ${pick.key} not run: ${claim.detail}`)
        continue
      }
      await record({ threadId: pick.key, rule: STATUS_RERUN_RULE, key: pick.status, value: pick.headSha })
      try {
        await writes.rerunStatuses(pick.repo, pick.headSha, pick.status.split(', '))
        await options.effects.confirm(claim.claim, { done: iso() })
      } catch (error) {
        warn(`hub launch: status rerun ${pick.key} failed: ${message(error)}`)
        await record({ threadId: pick.key, rule: STATUS_RERUN_RULE, key: pick.status, value: 'failed' })
      }
    }
  }

  /**
   * docketship#4856: a red PR with no Fix left on a base that stayed still for 14 days closes. Each closing story is written `ready` first, so a failed close leaves only a story that already reads from its open PR.
   * The `story-reopened` record goes before that write: from then on an older thread's done line cannot close the story. `fix-closed` keeps the hub from closing a PR the owner reopens.
   */
  async function stuckCloses(): Promise<void> {
    const writes = options.stuckWrites
    if (writes === undefined) return
    const picksOf = (d: LaunchInputs): StuckClosePick[] => stuckClosePicks(d, slots(d))
    const first = await core.fresh()
    if (first === null) return
    for (const found of reuse('stuck-close', first, picksOf)) {
      if (!(await holds())) return
      const d = await core.fresh()
      const pick = d === null ? undefined : picksOf(d).find((p) => p.key === found.key && p.headSha === found.headSha)
      const tried = `fix-close|${found.key}|${found.headSha}`
      if (pick === undefined || backoff.waiting(tried)) continue
      const claim = await options.effects.claim({ subject: pick.key, kind: 'settle', instance: `fix-close:${pick.headSha}` })
      if (!claim.claimed) {
        warn(`hub launch: close ${pick.key} not run: ${claim.detail}`)
        continue
      }
      let marked = false
      try {
        // The mirror can lag GitHub: the PR, its base and its closing issues are read again before anything is written.
        const issues = new Map(await Promise.all(pick.closing.map(async (issue) => [issue.key, await writes.liveIssue(issue.repo, issue.number)] as const)))
        const bar = liveCloseBar(pick, { pr: await writes.livePr(pick.repo, pick.number), branchTip: await writes.branchTip(pick.repo, pick.baseRef), issues })
        if (bar !== null) {
          await options.effects.release(claim.claim)
          backoff.failed(tried, bar, `hub launch: close ${pick.key} not run: GitHub reads that ${bar}`)
          continue
        }
        for (const story of pick.stories) {
          await record({ threadId: story.key, rule: STORY_REOPENED_RULE, key: pick.key, value: pick.headSha })
          await writes.readyStory(story.repo, story.number, `PR #${pick.number} closed: no Fix run left and ${pick.baseRef} did not move for 14 days`)
        }
        // Written before the close: a crash in between counts the PR as closed, so a PR the owner reopens is never closed again.
        await record({ threadId: pick.key, rule: FIX_CLOSED_RULE, key: pick.headSha, value: pick.baseTip })
        marked = true
        await writes.closePr(pick.repo, pick.number, pick.comment)
      } catch (error) {
        if (marked) await record({ threadId: pick.key, rule: FIX_CLOSED_RULE, key: pick.headSha, value: 'failed' })
        await options.effects.release(claim.claim)
        backoff.failed(tried, message(error), `hub launch: close ${pick.key} failed: ${message(error)}`)
        continue
      }
      await options.effects.confirm(claim.claim, { done: iso() })
    }
  }

  /** docketship#1145: a merged story PR's `cmd:` items run at the merge commit, on the agent that holds the checkout; the verify lease keeps two runs off one sha. */
  async function postMerges(): Promise<void> {
    const checks = options.checks
    if (checks === undefined) return
    const d = await core.fresh()
    if (d === null) return
    const attemptsOf = postMergeAttemptCounter(d.ledger.automation)
    for (const intent of pickPostMerges({ automation: d.ledger.automation, now: options.now() })) {
      if (postMergesInFlight.has(intent.mergeSha) || !(await holds())) continue
      if (backoff.waiting(`post-merge|${intent.mergeSha}`)) continue
      // Spent runs go to `escalatePostMerges`; a sha whose runs never wrote an outcome is not sent for good.
      if (attemptsOf(intent) >= POST_MERGE_RUN_LIMIT) continue
      const machineId = checks.machineOf(intent.repo)
      if (machineId === undefined) continue
      postMergesInFlight.add(intent.mergeSha)
      const release = (): void => void postMergesInFlight.delete(intent.mergeSha)
      void checks
        .run({ check: 'post-merge', repo: intent.repo, pr: intent.pr, sha: intent.mergeSha, machineId, subject: intent.subject })
        .then(() => void backoff.cleared(`post-merge|${intent.mergeSha}`))
        .catch((error: unknown) => backoff.failed(`post-merge|${intent.mergeSha}`, message(error), `hub launch: post-merge ${intent.repo}#${intent.pr} failed: ${message(error)}`))
        .then(release, release)
    }
  }

  /**
   * docketship#167 (epic #165): after a merge, each open story whose Done-when cites a path the PR changed, or that shares the epic of a story the PR closes, is dry-run once at the merge commit on the agent that holds
   * the checkout. A story whose run items all pass gets the "looks done" question (its `## Parked` bullet and `needs-decision`); a story with an unmet `owner:` item gets it with that item named. Nothing closes a story.
   * One `looks-done` record for the PR and merge commit keeps a story from a second run, and one `looks-done-pass` record keeps the merge's intent from a second read. The runs go on in the background, as `postMerges`' do.
   */
  async function looksDones(): Promise<void> {
    const checks = options.checks
    const gh = options.postMergeGh
    if (checks === undefined || gh?.changedPaths === undefined) return
    const d = await core.fresh()
    if (d === null) return
    for (const intent of pickLooksDoneIntents({ automation: d.ledger.automation, now: options.now() })) {
      if (looksDoneInFlight.has(intent.mergeSha) || backoff.waiting(`looks-done|${intent.mergeSha}`) || !(await holds())) continue
      const machineId = checks.machineOf(intent.repo)
      if (machineId === undefined) continue
      looksDoneInFlight.add(intent.mergeSha)
      const release = (): void => void looksDoneInFlight.delete(intent.mergeSha)
      const read = changedPathsOf(gh.changedPaths.bind(gh), gh.closingStories.bind(gh), intent)
      void read
        .then(async ({ changedPaths, closing }) => {
          const epicsOfPr = [...new Set(d.github.issues.filter((i) => i.repo.toLowerCase() === intent.repo.toLowerCase() && closing.includes(i.number)).flatMap((i) => (i.epic === null ? [] : [i.epic])))]
          const picks = pickLooksDone({ repo: intent.repo, pr: intent.pr, mergeSha: intent.mergeSha, changedPaths, closing, epicsOfPr, issues: d.github.issues, automation: d.ledger.automation })
          for (const pick of picks) {
            if (!(await holds())) return
            await dryRunStory({ repo: intent.repo, story: pick, pr: intent.pr, sha: intent.mergeSha, machineId, key: looksDoneKey(intent.pr, intent.mergeSha), backfill: false })
          }
          await record({ threadId: intent.subject, rule: 'looks-done-pass', key: intent.mergeSha, value: 'done' })
          backoff.cleared(`looks-done|${intent.mergeSha}`)
        })
        .catch((error: unknown) => backoff.failed(`looks-done|${intent.mergeSha}`, message(error), `hub launch: looks-done ${intent.repo}#${intent.pr} not read: ${message(error)}`))
        .then(release, release)
    }
  }

  /** docketship#183: commit times the hub has read, by `<repo>@<sha>` lower-cased. A commit's time never changes, so each sha is read from GitHub once per hub run. */
  const commitTimes = new Map<string, string>()

  /** docketship#183: the commit time of a head, or null when the port is absent or the read fails (the backfill then waits, since it cannot tell a story from evidence that predates it). */
  async function commitTimeOf(repo: string, sha: string): Promise<string | null> {
    const key = `${repo}@${sha}`.toLowerCase()
    const known = commitTimes.get(key)
    if (known !== undefined) return known
    const read = options.postMergeGh?.commitTime?.bind(options.postMergeGh)
    if (read === undefined) return null
    try {
      const time = await read(repo, sha)
      commitTimes.set(key, time)
      return time
    } catch (error) {
      warn(`hub launch: commit time of ${repo}@${sha.slice(0, 7)} not read: ${message(error)}`)
      return null
    }
  }

  /** docketship#183: a looks-done question parked on a story filed after the commit its dry run ran at is answered "leave it open", so the next pass clears the card a dry run on evidence that predates the story left. */
  async function retractLooksDones(): Promise<void> {
    if (options.retractLooksDone === undefined) return
    const d = await core.fresh()
    if (d === null) return
    if (options.postMergeGh?.commitTime === undefined) return
    for (const { repo, sha } of looksDoneAsks(d.github.issues)) await commitTimeOf(repo, sha)
    for (const story of pickLooksDoneRetractions(d.github.issues, commitTimes)) {
      if (!(await holds())) return
      try {
        await options.retractLooksDone(story)
      } catch (error) {
        warn(`hub launch: looks-done question on ${story} not retracted: ${message(error)}`)
      }
    }
  }

  /**
   * One story's dry run on the agent that holds the checkout, then its record: `card` (and the park) when every run item passed, else `none`. The check writes the story's `null` start record and, when the agent does not reply,
   * `failed`, so a story is not dry-run twice for one key. A failed run warns and moves on to the next story. `pr` is the merge's PR, or the story's own number for a backfill (the agent reads the story, not the PR).
   */
  async function dryRunStory(run: { repo: string; story: { story: SubjectKey; number: number }; pr: number; sha: string; machineId: string; key: string; backfill: boolean }): Promise<void> {
    const checks = options.checks
    if (checks === undefined) return
    const { repo, story, pr, sha, machineId, key, backfill } = run
    try {
      const report = await checks.run({ check: 'looks-done', repo, pr, sha, machineId, subject: story.story, story: story.number, ...(backfill ? { backfill: true } : {}) })
      const verdict = report.looksDone === undefined ? 'none' : looksDoneVerdict(report.looksDone)
      let recorded: 'closed' | 'card' | 'none' = 'none'
      if (verdict === 'close' && report.looksDone !== undefined) {
        if (options.closeLooksDone !== undefined) {
          await options.closeLooksDone(story.story, looksDoneCloseComment({ pr: backfill ? null : pr, sha, report: report.looksDone }))
          recorded = 'closed'
        } else {
          await park(story.story, looksDoneQuestion({ repo, story: story.number, pr: backfill ? null : pr, sha, report: report.looksDone }), `looks-done ${repo}#${story.number}`)
          recorded = 'card'
        }
      }
      await record({ threadId: story.story, rule: 'looks-done', key, value: recorded })
    } catch (error) {
      warn(`hub launch: looks-done ${repo}#${story.number} ${backfill ? `at the head of the default branch (${sha.slice(0, 7)})` : `after PR #${pr}`} failed: ${message(error)}`)
    }
  }

  /**
   * docketship#175 (epic #165): a story that a merge met before the merge pass (#167) shipped has no merge left to start its dry run. For each repo whose `develop` head the hub has seen, the open stories with a Done-when,
   * no open PR and no `looks-done` record are dry-run once at that head, at most 5 for one pass (`pickLooksDoneBackfill`), and a story whose run items all pass gets the same "looks done" question as a merge's. The check writes
   * each story's `looks-done` record (key `backfill@<sha>`), so a story runs once and a second pass at the same head sends none. One batch runs at a time across repos, one story after another, in the background.
   */
  async function looksDoneBackfills(): Promise<void> {
    const checks = options.checks
    if (checks === undefined || looksDoneBackfilling) return
    const d = await core.fresh()
    if (d === null) return
    for (const env of d.github.envs) {
      if (env.branch !== WATCHED_BRANCH || backoff.waiting(`looks-done-backfill|${env.repo.toLowerCase()}`)) continue
      const headTime = await commitTimeOf(env.repo, env.sha)
      if (headTime === null) continue
      const picks = pickLooksDoneBackfill({ repo: env.repo, headTime, issues: d.github.issues, automation: d.ledger.automation })
      const machineId = checks.machineOf(env.repo)
      if (picks.length === 0 || machineId === undefined || !(await holds())) continue
      looksDoneBackfilling = true
      void (async () => {
        for (const pick of picks) {
          if (!(await holds())) return
          await dryRunStory({ repo: env.repo, story: pick, pr: pick.number, sha: env.sha, machineId, key: looksDoneBackfillKey(env.sha), backfill: true })
        }
      })()
        .catch((error: unknown) => backoff.failed(`looks-done-backfill|${env.repo.toLowerCase()}`, message(error), `hub launch: looks-done backfill of ${env.repo} stopped: ${message(error)}`))
        .then(() => void (looksDoneBackfilling = false), () => void (looksDoneBackfilling = false))
      return
    }
  }

  /** docketship#2314: a merge sha with three failed runs, or three starts and no outcome, gets the bridge's comment, one thread that finds the cause and fixes it (docketship#4678) or, in a repo with no autostart or after a failed launch, a park (docketship#4318) on each closing story, and one `escalated` record, under the launch lease. Starts with no outcome park nothing when the sha's status proves a pass, or while that status cannot be read (docketship#4620). They close as `none` when no body the run reads has a `cmd:` or `journey:` item, and park nothing while such a body cannot be read (docketship#4778). */
  async function escalatePostMerges(): Promise<void> {
    const gh = options.postMergeGh
    if (gh === undefined) return
    const d = await core.fresh()
    if (d === null) return
    for (const { intent, what, lostSince, unsetVariableItems } of pickPostMergeEscalations({ automation: d.ledger.automation })) {
      if (postMergesInFlight.has(intent.mergeSha) || backoff.waiting(`post-merge-proof|${intent.mergeSha}`) || backoff.waiting(`post-merge-closing|${intent.mergeSha}`) || backoff.waiting(`post-merge-unset|${intent.mergeSha}`) || !(await holds())) continue
      if (unsetVariableItems !== undefined) {
        await noteUnsetVariables(gh, intent, unsetVariableItems)
        continue
      }
      // docketship#4678: a gated repo gets a fix thread, which takes a thread slot like an autostart; with none free the sha waits, and nothing is read or written for it.
      const fixing = fixRoom(d)
      const gated = fixing.gated(intent.repo)
      if (gated && !fixing.room) continue
      postMergesInFlight.add(intent.mergeSha)
      try {
        if (lostSince !== undefined && options.checks?.proven !== undefined) {
          let passed: boolean
          try {
            passed = await options.checks.proven({ subject: intent.subject, repo: intent.repo, pr: intent.pr, sha: intent.mergeSha }, lostSince)
          } catch (error) {
            backoff.failed(`post-merge-proof|${intent.mergeSha}`, message(error), `hub launch: post-merge ${intent.repo}#${intent.pr} not escalated yet, its status was not read: ${message(error)}`)
            continue
          }
          if (passed) {
            await options.sources.settle()
            continue
          }
        }
        let numbers: number[] | null = null
        // docketship#4778: a run with no item posts no status, so its lost replies prove nothing; the bodies it reads say whether it had anything to run.
        if (gated || lostSince !== undefined) {
          let itemless = false
          try {
            numbers = await gh.closingStories(intent.repo, intent.pr)
            if (lostSince !== undefined) {
              const bodies = await Promise.all((numbers.length > 0 ? numbers : [intent.pr]).map((number) => gh.body(intent.repo, number)))
              itemless = bodies.every((body) => parseDoneCheckItems(body).length === 0)
            }
            backoff.cleared(`post-merge-closing|${intent.mergeSha}`)
          } catch (error) {
            backoff.failed(`post-merge-closing|${intent.mergeSha}`, message(error), `hub launch: post-merge ${intent.repo}#${intent.pr} not escalated yet, its closing stories were not read: ${message(error)}`)
            continue
          }
          if (itemless) {
            await record({ threadId: intent.subject, rule: 'post-merge', key: intent.mergeSha, value: 'none' })
            await options.sources.settle()
            continue
          }
        }
        if (gated && numbers !== null) {
          const story = numbers[0]
          if (story !== undefined) {
            const outcome = await startPostMergeFix(
              { story: `story:${intent.repo}#${story}` as SubjectKey, repo: intent.repo, pr: intent.pr, sha: intent.mergeSha, what },
              (fresh) => pickPostMergeEscalations({ automation: fresh.ledger.automation }).some((e) => e.intent.mergeSha === intent.mergeSha),
            )
            if (outcome === 'waiting') continue
            if (outcome === 'launched') {
              try {
                await gh.comment(intent.repo, intent.pr, fixLaunchComment(intent, what))
              } catch (error) {
                warn(`hub launch: post-merge fix comment for ${intent.repo}#${intent.pr} failed: ${message(error)}`)
              }
              await record({ threadId: intent.subject, rule: 'post-merge', key: intent.mergeSha, value: 'escalated' })
              await options.sources.settle()
              continue
            }
            // The launch failed: the question goes to the owner as it did before docketship#4678.
          }
        }
        try {
          await gh.comment(intent.repo, intent.pr, escalationComment(intent, what))
        } catch (error) {
          warn(`hub launch: post-merge escalation comment for ${intent.repo}#${intent.pr} failed: ${message(error)}`)
        }
        if (numbers === null) {
          numbers = []
          try {
            numbers = await gh.closingStories(intent.repo, intent.pr)
          } catch (error) {
            warn(`hub launch: post-merge closing stories for ${intent.repo}#${intent.pr} not read: ${message(error)}`)
          }
        }
        const question = postMergeQuestion({ repo: intent.repo, pr: intent.pr, sha: intent.mergeSha, what })
        for (const number of numbers) await park(`story:${intent.repo}#${number}`, question, `post-merge ${intent.repo}#${intent.pr}`)
        await record({ threadId: intent.subject, rule: 'post-merge', key: intent.mergeSha, value: 'escalated' })
        await options.sources.settle()
      } finally {
        postMergesInFlight.delete(intent.mergeSha)
      }
    }
  }

  /** docketship#4797: one comment on each story the PR closes (the PR's own when it closes none), then `escalated`. No fix thread, label or parked question. The sha stays open while a comment is not written. */
  async function noteUnsetVariables(gh: NonNullable<LaunchRunnerOptions['postMergeGh']>, intent: PostMergeIntent, items: readonly UnsetVariableItem[]): Promise<void> {
    postMergesInFlight.add(intent.mergeSha)
    try {
      const stories = await gh.closingStories(intent.repo, intent.pr)
      const { marker, body } = unsetVariableComment(intent, items)
      for (const number of stories.length > 0 ? stories : [intent.pr]) await gh.noteOnce(intent.repo, number, marker, body)
      await record({ threadId: intent.subject, rule: 'post-merge', key: intent.mergeSha, value: 'escalated' })
      backoff.cleared(`post-merge-unset|${intent.mergeSha}`)
      await options.sources.settle()
    } catch (error) {
      backoff.failed(`post-merge-unset|${intent.mergeSha}`, message(error), `hub launch: post-merge ${intent.repo}#${intent.pr}: the unset-variable comment was not written: ${message(error)}`)
    } finally {
      postMergesInFlight.delete(intent.mergeSha)
    }
  }

  /** docketship#4678: the repo gate autostart uses, and whether a thread slot is free (an hourly budget of 0 is a paused autostart). */
  const fixRoom = (d: LaunchInputs): { gated: (repo: string) => boolean; room: boolean } => {
    const s = slots(d)
    return { gated: (repo) => s.policyOf(repo.toLowerCase())?.autostart != null, room: s.slotBudget !== 0 && s.cap - runningAll(d) > 0 }
  }

  /**
   * docketship#4678: one `thread-on-this` launch that finds why a merge sha's post-merge check failed and fixes it in a new PR. The claim is keyed by the PR and the sha, so the two ways in (an escalation and a
   * story already parked with the question) share one launch per merge sha, and the `post-merge-fix` record is the second guard. A verb that queued the press or found no slot writes nothing, so a later pass tries again;
   * a verb that threw spends the try (claim held, record `failed`) and the caller asks the owner.
   */
  async function startPostMergeFix(fix: { story: SubjectKey; repo: string; pr: number; sha: string; what: string }, stillPicked: (d: LaunchInputs) => boolean): Promise<'launched' | 'failed' | 'waiting'> {
    const subject = postMergeSubjectOf(fix.repo, fix.pr)
    const thrown: { message: string | null } = { message: null }
    const outcome = await run({
      what: `post-merge fix ${fix.repo}#${fix.pr} on ${fix.story}`,
      key: fix.story,
      op: 'thread-on-this',
      flags: { text: postMergeFixText(fix) },
      claim: { subject, kind: 'launch', instance: `post-merge-fix:${fix.sha}` },
      spends: (error) => {
        thrown.message = message(error)
        return true
      },
      stillPicked: (d) => !postMergeFixStarted(d.ledger.automation, subject, fix.sha) && fixRoom(d).room && stillPicked(d),
    })
    if (thrown.message !== null) {
      await record({ threadId: subject, rule: 'post-merge-fix', key: fix.sha, value: 'failed' })
      return 'failed'
    }
    if (outcome !== 'launched') return 'waiting'
    await record({ threadId: subject, rule: 'post-merge-fix', key: fix.sha, value: 'launched' })
    return 'launched'
  }

  /** docketship#4678: a closed story whose card still asks the parked post-merge question gets the fix thread the question's first option names, and the bullet an answer, so the card leaves needs-you. */
  async function postMergeFixes(out: string[]): Promise<void> {
    const picksOf = (d: LaunchInputs) => {
      const s = slots(d)
      return s.slotBudget === 0
        ? []
        : pickPostMergeFixes({ rows: d.rows, automation: s.automation, queued: s.queued, gated: fixRoom(d).gated }).slice(0, Math.max(0, s.cap - runningAll(d)))
    }
    const first = await core.fresh()
    if (first === null) return
    for (const pick of reuse('post-merge-fix', first, picksOf)) {
      const outcome = await startPostMergeFix(
        { story: pick.key, repo: pick.repo, pr: pick.pr, sha: pick.sha, what: pick.what },
        (d) => picksOf(d).some((p) => p.key === pick.key && p.sha === pick.sha),
      )
      if (outcome !== 'launched') continue
      out.push(pick.key)
      try {
        await options.answerPostMerge?.(pick.key, pick.sha, iso())
      } catch (error) {
        warn(`hub launch: post-merge fix on ${pick.key} started, but its parked question was not answered: ${message(error)}`)
      }
    }
  }

  return {
    /** reqts/adopt-orphan-issues.md: runs after autostart and every other rule, so an adoption never takes a slot a build would use. `slots` reads the cap net of every launch this pass (`unseen`). */
    adopt: (started: string[]): Promise<void> => adoptOrphans(started),
    /** Every rule but autostart, in the bridge's order; `started` collects the stories a rule launched. */
    async run(started: string[]): Promise<void> {
      await quota(started)
      await superseded()
      await verify(started)
      await briefRewrites(started)
      await parkedAnswers(started)
      await postMergeFixes(started)
      await recommendationWrites(started)
      await retry(started)
      await configRetry(started)
      await internalRetry(started)
      await reviewRelaunch(started)
      await outageRetry(started)
      await causeCleared(started)
      await restore()
      await cleanup(started); await staleReds()
      await fixes(started)
      await fixRetries(started)
      await sendFixes(started, (pick) => pick.exhaustedBase !== undefined)
      await stuckCloses()
      await statusReruns()
      await aiReviews(started)
      await moscowReviews(started)
      await moscowStatuses()
      await aiFixes(started)
      await doneChecks()
      await postMerges()
      await looksDones()
      await looksDoneBackfills()
      await retractLooksDones()
      await escalatePostMerges()
    },
  }
}

/** docketship#3844: the inputs of the update-branch pick; the repo's autostart gate comes from the slots, its merge-hold lists from the policy. */
const staleRedInput = (d: LaunchInputs, s: Pick<LaunchSlots, 'policyOf'>): StaleRedInput => ({
  rows: d.rows,
  prs: d.github.prs,
  issues: d.github.issues,
  envs: d.github.envs,
  automation: d.ledger.automation,
  policyOf: (repo) => {
    const own = d.policy.repos[repo.toLowerCase()]
    return own === undefined ? undefined : { autostart: s.policyOf(repo)?.autostart ?? null, mergeHold: own.mergeHold }
  },
  fixSkipChecksOf: (repo) => d.policy.repos[repo.toLowerCase()]?.fixSkipChecks ?? DEFAULT_FIX_SKIP_CHECKS,
})

/** The rows the hub updates in place of a Fix, read when the first red PR row asks. */
function staleRedOf(d: LaunchInputs, s: Pick<LaunchSlots, 'policyOf'>): (key: SubjectKey) => boolean {
  let keys: Set<SubjectKey> | undefined
  return (key) => (keys ??= new Set(pickStaleReds(staleRedInput(d, s), 'hold').map((pick) => pick.key))).has(key)
}

/** docketship#4067: the red PRs whose Fix run failed in an API outage and whose one retry, 30 minutes after it, is due. */
const outageRetryPicks = (d: LaunchInputs, s: LaunchSlots) => pickOutageRetries({ slotBudget: s.slotBudget, rows: d.rows, prs: d.github.prs, automation: d.ledger.automation, policyOf: s.policyOf, nowMs: d.at.getTime(), queued: s.queued })

/** reqts/internal-error-retry.md: the failed `internal` launches whose one retry, 10 minutes after the failure, is due. */
const reviewRelaunchPicks = (d: LaunchInputs, s: LaunchSlots) => pickReviewRelaunches({ slotBudget: s.slotBudget, rows: d.rows, launches: d.launches, automation: d.ledger.automation, prs: d.github.prs, ...(d.fixRecordsOf === undefined ? {} : { recordsOf: d.fixRecordsOf }), policyOf: s.policyOf, nowMs: d.at.getTime(), queued: s.queued })
const internalRetryPicks = (d: LaunchInputs, s: LaunchSlots) => pickInternalRetries({ slotBudget: s.slotBudget, rows: d.rows, launches: d.launches, automation: d.ledger.automation, prs: d.github.prs, policyOf: s.policyOf, nowMs: d.at.getTime(), queued: s.queued })
