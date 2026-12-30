// #2109: the rows are the picker page's `PageRow`s: `buildPageRows` (packages/hub/src/rows/page-rows.ts) adds the display fields, the thread-owner overlay, the viewer
// rewrite and `withoutThreadCommands`; the queue decoration and the role gate run first, in the bridge's order. `project` filters by a registry checkout path.
// #2055: the hub's `rows` service. A row is what the bridge's `deriveRows` builds from GitHub issues and PRs, T3 threads, a ledger and a
// policy. The hub feeds it from its own state through the bridge's own readers of it: the GitHub mirror through `createGithubSource` (the mirror-to-graph
// mappers, the issue facts with lint and the feature map, the PR snapshots with the reviewed sha) and the threads the agents report.
// The derive runs again only when a version counter moved (a mirror write, a thread write, a ledger or policy change) or the clock passed the first
// instant a row changes with time alone; otherwise a find or get reads the held rows.
import { randomUUID } from 'node:crypto'
import { BadRequest, Conflict, NotFound, NotImplemented, Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import { z } from 'zod'
import type { Viewer } from '../../../src/core/addressee.ts'
import { bindThread, isSubjectKey } from '../../../src/launch/bind-thread.ts'
import { isAfterMergeOutput, RUN_OUTPUT_COMMENT } from '../../../src/core/run-step.ts'
import { createRowCache, deriveRows, fingerprintOf, type DerivedRows } from '../../../src/core/derive.ts'
import { staleNoteIndexOf } from '../../../src/core/heal.ts'
import type { AutomationIndex } from '../../../src/core/source-lookup.ts'
import { deployWaitsOf, withNoStepDeployWaits } from '../../../src/core/deploy-wait.ts'
import { isLiveRun, type AutomationRecord, type GithubSnapshot, type LaunchRecord, type LedgerSnapshot, type PolicySnapshot, type Row, type SubjectKey, type ThreadFacts, type ThreadRecord } from '../../../src/core/model.ts'
import { activeRun } from '../../../src/core/work.ts'
import { fixEndings, type FixRecordsOf } from '../../../src/launch/fix-ending.ts'
import { fixRetryReader } from '../../../src/launch/fix-retry.ts'
import { fixSkipNotes, listedAutostart, PICKED_NOTE } from '../../../src/launch/autostart.ts'
import { DEFAULT_FIX_SKIP_CHECKS } from '../../../src/core/process-checks.ts'
import { threadUrl } from '../../../src/t3/thread-index.ts'
import { decorateQueuedRows, runningThreadCount } from '../../../src/launch/start-queue.ts'
import { createRepoLock, type RepoLock } from '../../../src/launch/repo-lock.ts'
import { validUntil } from './github-read/github-source.ts'
import { createPageDetails, createPageDetailsCache } from './rows/page-row-details.ts'
import { frozenCopy } from './rows/frozen-row.ts'
import { diffPageRows } from '../../../src/core/page-rows-diff.ts'
import { lessonPolicyOf } from '../../../src/core/lesson.ts'
import { buildPageRows, createPageRowReuse, currentThreadIdOf, projectOfRepo } from './rows/page-rows.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import { repoOffRows, repoOfRepoOffKey } from './rows/repo-off-card.ts'
import { isRetriedNightly, STATUS_REVIEW_RULE } from '../../../src/core/status-review.ts'
import { awaitingRetry, READY_APPROVAL_RULE, readyApprovalRows, readyApprovalStories, repoOfReadyApprovalKey, reviewIsLive, type CardReport } from './rows/ready-approval-card.ts'
import { lessonIdOfRowKey, lessonRows } from './rows/lesson-card.ts'
import { createCarriedLessons, type CarriedLessonsReads } from './rows/carried-lessons.ts'
import type { LessonPromotions } from './lesson-promotion.ts'
import type { AuditLaunchPlan } from './audit-launch.ts'
import type { PromoteThreadPlan } from './lesson-auto-promote.ts'
import type { LessonFacts } from '../../../src/ports/lesson-store.ts'
import { gateRows } from './rows/role-gated-rows.ts'
import { environmentIdOfArgs } from '../../../src/t3/environments.ts'
import { normalizeProject } from '../../../src/config/project-path.ts'
import type { AgentLink, ThreadsPort } from './agent-link.ts'
import type { HubGithub } from './github.ts'
import type { LiveChange } from './live-events.ts'
import { readGithubSnapshot } from './mirror-snapshot.ts'
import { findPage, type FindOptions, type FindPage } from './find.ts'
import { offLock, underRepoLock as holdRepoLock } from './repo-scope.ts'
import { ROW_LEDGER_VERBS } from './row-writes.ts'
import { flagHashOf } from './flag-card.ts'
import { createCardCheck } from './card-check.ts'
import { createCardRefresh } from './card-refresh.ts'
import { createStaleChecker, staleCandidates } from './stale-checker.ts'
import { createAskRewrite } from './ask-rewrite.ts'
import { createRecommendationPick } from './recommendation-pick.ts'
import { createCardReason } from './card-reason.ts'
import { createCardExtract } from './card-extract.ts'
import { currentOwner } from '../../../src/core/owner.ts'
import type { CardReasonRequest } from '../../../src/core/card-reason.ts'
import type { CardExtractRequest } from '../../../src/core/card-extract.ts'
import type { RecommendationPickRequest } from '../../../src/core/recommendation-pick.ts'
import type { AskRewriteRequest } from '../../../src/core/ask-rewrite.ts'
import type { ApprovedCard } from '../../../src/core/approved-cards.ts'
import { createKeepAttempt } from './row-keep-attempt.ts'
import { createAbandonAttemptsOnBudgetStop } from './row-abandon-attempts.ts'
import { createRowGithubVerbs, unwiredGithubVerbs, type GithubWrites, type RowRoleGate } from './row-github-verbs.ts'
import { createRowWorktreeVerbs } from './row-worktree-verbs.ts'
import { createRowThreadVerbs, dismissOpenQuestion, type RowThreadVerbDeps } from './row-thread-verbs.ts'
import { launchHistory } from './launch-history.ts'
import { withActionLog, withAnsweredRequests, type ActionLogDeps } from './row-action-log.ts'
import type { LessonStore } from '../../../src/ports/lesson-store.ts'
import { createRowLaunchVerbs, isLabelApproval, ROW_LAUNCH_VERBS, type LaunchAnswer, type LaunchOptions, type SentModels } from './row-launch-verbs.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { RowIdSchema, RowsQuerySchema } from './schemas.ts'
import type { RowLogWrites, RowWrites } from './row-writes.ts'
import { sourceThreadOf, type HeldThread } from './thread-store.ts'
import { ownRepo } from '../../../src/core/own-repo.ts'

/** How long a failed derive is kept for its stamp before the next request tries again. */
const FAILED_RETRY_MS = 5000
const DEFAULT_LIMIT = 10
/**
 * The page reads every row in one request (the bridge's former `GET /api/rows` was unpaged), so the cap is 5000: above the row count the bridge serves today
 * and below a size that would stall the event loop on one request. A caller that wants fewer sends `$limit`.
 */
const MAX_LIMIT = 5000

/** docketship#5438: the launch runner's slot limits, as {@link RowsOptions.fixSlots} reads them. */
interface FixSlots {
  maxThreads: number
  slotBudget: number | null
  hold: string | null
}

export interface RowsOptions {
  /** docketship#4067: reads the state of a card's issue or PR on GitHub (`readSubjectState`). Absent: no card is checked and none shows "checked N min ago". */
  /** docketship#4067: the time of the newest commit on a base branch that changed `.github/workflows` after `since` (ISO), or null. Absent: no card is checked for a stale checker. */
  workflowChange?: (repo: string, baseRef: string, since: string) => Promise<string | null>
  /** docketship#4067: one POST of a request body to TypeSafe's System One API; it throws when the call fails. Absent: a thread's ask stays as the thread wrote it. */
  askRewrite?: (body: AskRewriteRequest) => Promise<unknown>
  /** docketship#61: one POST of a request body to TypeSafe's System One API, for the option a drafted recommendation names; it throws when the call fails. Absent: a drafted recommendation leads with the card's first option. */
  recommendationPick?: (body: RecommendationPickRequest) => Promise<unknown>
  /** docketship#200: one Messages API call to Claude Haiku, for the reason and After this sentence of a card TypeSafe picked an option for; it throws when the call fails. Absent: the card keeps TypeSafe's wording. */
  cardReason?: (body: CardReasonRequest) => Promise<unknown>
  /** docketship#225: one Messages API call to Claude Haiku, to read a card built from unstructured thread prose into a task or a set of choices; it throws when the call fails. Absent: the card stays as the thread wrote it. */
  cardExtract?: (body: CardExtractRequest) => Promise<unknown>
  /** docketship#4067: the cards the owner approved, read on every compute; absent: none. */
  approvedCards?: () => readonly ApprovedCard[]
  cardState?: (repo: string, kind: 'story' | 'epic' | 'pr', number: number) => Promise<'open' | 'closed' | 'merged'>
  /** The launch ledger the derive reads. Default: no launches, adoptions, snoozes or automation records. */
  ledger?: () => LedgerSnapshot
  /** The per-repo policy the derive reads. Default: `{ repos: {} }`, so every repo reads the core's default policy. */
  policy?: () => PolicySnapshot
  /** Moves whenever `ledger()` or `policy()` would return something different. Without one the hub compares the value itself (JSON) on every read. */
  ledgerVersion?: () => number | string
  policyVersion?: () => number | string
  /** `stories --lint` hits by issue number for a repo (lowercase), as `createGithubSource` takes them. Default: none. */
  lint?: (repo: string) => ReadonlyMap<number, readonly string[]> | undefined
  /** The sha of a PR's reviewed-sha comment, by `pr:owner/repo#N`. Default: none. */
  reviewedSha?: (prKey: string) => string | null
  /** The subject keys waiting in the bridges' shared start queue, in launch order (read-only; #2082). Ready rows then carry Start now and a waiting row reads `Queued (N running)`, as the bridge's `withQueuedRows` does. Default: no queue. */
  startQueue?: () => Promise<readonly string[]> | readonly string[]
  /** #2100: repos (lowercase) the bridges' shared `repos:disabled` pref turns off; the derive never reads them. Its changes must move `ledgerVersion`. Default: none. */
  disabledRepos?: () => readonly string[]
  /** docketship#4304: when each switched-off repo went off (lowercase repo to ISO instant), from the hub's `repo-off-at:` prefs. A repo with no entry was turned off by its own switch and raises no card. Default: none. */
  repoOffAt?: () => Promise<ReadonlyMap<string, string>> | ReadonlyMap<string, string>
  /** docketship#4304: the `turn-on` verb of a repo-off card: switches the repo on through the same path as `POST /api/repo-settings:switch`, so the journal names who pressed it. Absent: the verb answers 501. */
  turnRepoOn?: (repo: string, params: Params) => Promise<void>
  /** The nightly status review's reports and records, behind its ready-approval cards. `approve` adds the `approved` label to the numbered stories of a repo; either hook absent: its answer is a 501. Their changes must move `ledgerVersion`. Default: no card. */
  statusReviewCard?: { reports: () => readonly CardReport[]; records: () => readonly AutomationRecord[]; record?: (record: AutomationRecord) => Promise<void>; approve?: (repo: string, numbers: readonly number[]) => Promise<void> }
  /** #2103: who is looking, as the bridge's `createViewerReader` resolves it. A row addressed to someone else moves to Waiting, as in the bridge's page rows. `null` (unresolved) leaves every row as derived. Default: none. */
  viewer?: () => Promise<Viewer | null> | Viewer | null
  /**
   * #2109: the registry projects the page groups rows by (checkout path and `owner/repo`). The hub holds no checkout paths itself (an agent reports repos only), so a row's `project` is `''`
   * and `?project=` matches nothing until this supplies them. Default: none.
   */
  projects?: () => ReadonlyArray<{ dir: string; repo: string }>
  /** #2109: the viewer role gate's reasons (TEAM-4): a Merge, Mark reviewed or Fix button the role does not reach reads as disabled. Its answers move with `viewer`, which the stamp covers. Default: no gate. */
  roleGate?: RowRoleGate
  /** #2109: the other people's threads on a subject (`HubLedger.threadRecordsFor`). Its changes must move `ledgerVersion`. Default: none. */
  threadRecordsFor?: (subject: SubjectKey) => ThreadRecord[]
  /**
   * #2109: why no Fix was pressed on each red PR row, by subject. Read on every request. Default (docketship#2161): the bridge's `fixSkipNotes` over the hub's own rows, issues, PRs, policy, launch ledger and
   * start queue, when `policy` is set. Without `fixSlots` the hub reads no slot limit: a row waiting only on a slot gets no note, and nothing is said
   * about the bridge's own T3 being unreachable.
   */
  fixNotes?: () => ReadonlyMap<SubjectKey, string>
  /**
   * docketship#5438: the launch runner's own slot limits at `at`, read on every request: the thread cap it starts under, the hourly autostart budget (null when no rate is set, 0 when a hold or a spent rate
   * stops it) and `hold`, the reason a pause, a load hold or a usage hold stops it (`Starts wait: ...`), else null. The default notes read them so a red PR row the launch runner cannot start yet names the first
   * limit that held it, instead of reading no note. Absent, or null: the notes read no slot limit, as before.
   */
  fixSlots?: (at: Date) => FixSlots | null
  /** docketship#145: moves whenever `fixSlots` would answer something different (the ledger, the machines' reports, the usage, the hour's window). A stamp whose version is unchanged keeps the last answer and does not call `fixSlots`. Absent: every stamp calls it. */
  fixSlotsVersion?: () => number | string
  /** #2109: epic issue number to ladder prefix for a repo, from the docs/goals on its develop commit (the bridge's `readDevelopEpicPrefixes`); absent when unknown. Feeds `ladderId` and `epicCode`. Read when the rows are derived, so a new develop commit shows at the next derive. Default: none. */
  epicPrefixes?: (repo: string) => ReadonlyMap<number, string> | undefined
  /**
   * #2109: the label the page shows for the machine whose agent holds a thread (`threadMachine`, printed in button text). The agent reports only its `machineId` (its host name), which is what the bridge
   * shows for another machine unless that machine's config sets `localLabel`; a label the agent does not report comes from hub config through this. Default: the machine id.
   */
  machineLabel?: (machineId: string) => string
  /**
   * #2109: the T3 link for a thread id. Default (docketship#2161): `t3code://threads/<environment id>/<thread id>` with the T3 environment id the agent of the machine that holds the thread
   * reported in its `hello`, so the link opens in that machine's T3; null for a thread no agent lists and for a machine whose T3 had no environment id.
   */
  threadUrlFor?: (threadId: string) => string | null
  /** docketship#4075: what the `lesson:<id>` rows (and, docketship#4076, a story row's carried lessons) are derived from, a number that moves with every lesson write, and the verbs of the card. Absent on a hub with no hub store: no lesson rows. */
  lessons?: { facts(): readonly LessonFacts[]; version(): number; verbs: LessonPromotions; /** docketship#4855: whether the hub promotes a lesson of `repo` with no press. */ autoPromotes(repo: string): boolean } & Pick<CarriedLessonsReads, 'carriedBrief'>
  /** docketship#2161: the `autostart:repos` allowlist the bridges share (lowercase repos), or null when unset; it gates which repos' red PRs get a Fix, as the bridge's `gatedPolicyOf` applies it. Default: none. */
  autostartRepos?: () => readonly string[] | null
  /** docketship#2161: the hub runs its fix path (`allowCommands`), as the bridge words fix notes only when it has a fix launcher. `createHubApp` sets it from `allowCommands`. Default: false, so no note. */
  fixPath?: boolean
  /** The hub's launch runner reruns the failed CI jobs of a checks-only head whose Fix settled with no push, so its Fix notes read that rerun before a relaunch. Default: false. */
  rerunsChecks?: boolean
  /** The clock. Default: the real clock. */
  now?: () => Date
  /** The derive. Default: the bridge's `deriveRows`; a test injects a spy over it. */
  derive?: typeof deriveRows
  /**
   * #2584 P4: the incremental derive (`createIncrementalDerive`). With it the rows come from the hub store, current as of the call, and `derive` is not called. Default: none.
   * #2763: `derivedStored` answers from the stored rows while a restarted hub's first pass has not finished, and `release` lets that pass begin once a compute has finished. Both default to `derived` and no-op.
   */
  incremental?: { derived(): Promise<Pick<DerivedRows, 'rows' | 'nextChangeAt'>>; derivedStored?(): Promise<Pick<DerivedRows, 'rows' | 'nextChangeAt'>>; release?(): void; version?(): number; automation?(): AutomationIndex | undefined }
  /** docketship#2229: the hub's writes to the state the bridges share; the ledger and queue verbs answer 501 without it. */
  writes?: RowWrites
  /** STL-12: the row log's writes, built with or without `allowCommands`. The derive observes its core rows through it; default: `writes`. */
  rowLog?: RowLogWrites
  /** The per-repo lock the write verbs and `POST /api/rows/bindings` run under, as the bridge's action and bindings routes did. Default: one lock of the hub's own. A test injects a recording one. */
  repoLock?: RepoLock
  /** Hub saturation: the fewest ms between two computes while rows are held; a read inside the window gets the held rows and one recompute follows. Default 0 (every stamp move recomputes); the hub's `serve` sets 1000. */
  minRecomputeMs?: number
  /**
   * docketship#265: after a compute that took `d` ms, an unforced compute (the row-log observer's, the live feed's) waits at least `computeRestRatio * d` ms from its end, so the compute holds at most
   * one part in `1 + computeRestRatio` of the main thread however long it grows. A forced one (a verb's answer, a background answer) does not wait. Default 0 (no rest); the hub's `serve` sets 4.
   */
  computeRestRatio?: number
  /** Hub saturation: the longest a verb waits for a recompute that holds its write before it answers with the held row. Default 750. */
  answerWaitMs?: number
  /** docketship#2229: reads the shared store again, after a write, so the row a verb answers with holds the write. Default: nothing. */
  settle?: () => Promise<void>
  /** docketship#2337: writes the journal event of each verb and launch press (`createJournalWriters(...).verb`). Default: none. */
  journal?: ActionLogDeps['journal']
}

/** The lock key of a subject key (`story:o/r#7`, `env:o/r@branch`): its lowercase `owner/repo`, as the bridge's `repoLockKey` is. */
const lockKeyOf = (subject: string): string => {
  const body = subject.slice(subject.indexOf(':') + 1)
  const ends = ['#', '@'].map((c) => body.indexOf(c)).filter((i) => i >= 0)
  return body.slice(0, ends.length === 0 ? body.length : Math.min(...ends)).toLowerCase()
}


/** The Fix scan as the rows read it: each red PR row's note, and the merge holds of each held escalated Fix relaunch (docketship#4841), both by subject. */
interface FixRead {
  notes: ReadonlyMap<SubjectKey, string>
  heldRelaunches: ReadonlyMap<SubjectKey, string>
}

interface RowsDeps extends RowsOptions {
  github: HubGithub
  threads: Pick<ThreadsPort, 'list' | 'version' | 'get'> & { t3EnvironmentIds?: () => Record<string, string>; connected?: () => string[]; launchOn?: AgentLink['launchOn']; machineOfEnvironment?: AgentLink['machineOfEnvironment']; cliPathOf?: AgentLink['cliPathOf'] }
  /** docketship#2231: the launch verbs' settings. Without them each launch verb answers 503. */
  launch?: { options: LaunchOptions; sentModels: SentModels; gh?: Pick<GitHubPort, 'run'> | undefined; lessons?: Pick<LessonStore, 'matching' | 'carried'> | undefined }
  /** #2228: what the thread verbs need beyond the rows: the link's `get` and `command`, the stop-request writer and the follow-up model. */
  verbs: Pick<RowThreadVerbDeps, 'automation' | 'followUpModel' | 'newId'> & { link: RowThreadVerbDeps['threads'] & { get(threadId: string): Promise<{ machineId: string } | undefined> }; /** #2232: the launch thread ids a machine's agent reported (`AgentLink.reported`). Default: none. */ reportedLaunches?: (machineId: string) => ReadonlySet<string> }
  /** #2230: the GitHub write path. Without it the GitHub verbs answer 503. */
  githubWrites?: GithubWrites
  /** Where a verb's read-back failure and a fall-back to the login are reported. Default: nowhere. */
  log?: (message: string) => void
}

/** The fewest ms between two rows computes on a live hub. */
export const LIVE_MIN_RECOMPUTE_MS = 1000
/** docketship#265: a live hub rests 4 times the length of its last compute before an unforced one, so the compute holds at most a fifth of the main thread. */
export const LIVE_COMPUTE_REST_RATIO = 4

const EMPTY_LEDGER: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation: [] }
const EMPTY_POLICY: PolicySnapshot = { repos: {} }

/**
 * docketship#2787: the facts of each held thread. Every runner converts the whole list on every read, and the hub's thread store hands back the same record for an unchanged thread.
 * docketship#3014: the store builds a held thread per read, so the facts are kept by the record the held thread came from (`sourceThreadOf`); a held thread with no source is its own key.
 */
const factsOf = new WeakMap<object, ThreadFacts>()

/** An agent's thread as `deriveRows` reads it. The link carries the messages in the order the source read them (newest first). Fields an older agent omits read as absent. */
export const threadFactsOf = (thread: HeldThread): ThreadFacts => {
  const key = sourceThreadOf(thread) ?? thread
  const held = factsOf.get(key)
  if (held !== undefined) return held
  const facts = convertThread(thread)
  factsOf.set(key, facts)
  return facts
}

const convertThread = (thread: HeldThread): ThreadFacts => ({
  threadId: thread.threadId,
  createdAt: thread.createdAt,
  updatedAt: thread.updatedAt,
  settledAt: thread.settledAt,
  archivedAt: thread.archivedAt,
  deletedAt: thread.deletedAt,
  lastVisitedAt: thread.lastVisitedAt ?? null,
  branch: thread.branch,
  relationshipToParent: thread.relationshipToParent ?? null,
  parentThreadId: thread.parentThreadId,
  pullRequests: thread.pullRequests ?? [],
  runs: thread.runs,
  messages: thread.messages,
  openUserInput: thread.openUserInput?.text ?? null,
  ...(thread.openUserInput?.questions === undefined ? {} : { openQuestions: thread.openUserInput.questions }),
  ...(thread.cancelledUserInput === undefined ? {} : { cancelledUserInput: thread.cancelledUserInput }),
  subagents: thread.subagents,
  ...(thread.openTool === undefined ? {} : { openTool: thread.openTool }),
  ...(thread.pendingBackgroundTasks === undefined ? {} : { pendingBackgroundTasks: thread.pendingBackgroundTasks }),
  ...(thread.latestItemAt === undefined ? {} : { latestItemAt: thread.latestItemAt }),
  ...(thread.goalLineSeen === undefined ? {} : { goalLineSeen: thread.goalLineSeen }),
  ...(thread.missingWorktree === undefined ? {} : { missingWorktree: thread.missingWorktree }),
  // docketship#3240: the flags the agent refuses a settle for (docketship#3231); the archive reconcile reads them.
  ...(thread.pinnedAt == null ? {} : { pinnedAt: thread.pinnedAt }),
  ...(thread.autoSettleDisabledAt == null ? {} : { autoSettleDisabledAt: thread.autoSettleDisabledAt }),
  ...(thread.ownerTyped === undefined ? {} : { ownerTyped: thread.ownerTyped }),
  ...(thread.serverUserMessages === undefined ? {} : { serverUserMessages: thread.serverUserMessages }),
  ...(thread.openedAt === undefined ? {} : { openedAt: thread.openedAt }),
  ...(thread.snoozedUntil == null ? {} : { snoozedUntil: thread.snoozedUntil }),
})

const sectionOf = (row: PageRow): string => row.presentation.section

/** How `find` reads a row: `section` is the presentation section, `repo` compares in any case and `project` ignores trailing slashes. */
const FIND_OPTIONS: FindOptions<PageRow> = {
  defaultLimit: DEFAULT_LIMIT,
  id: 'key',
  maxLimit: MAX_LIMIT,
  read: { section: sectionOf },
  normalize: {
    repo: (value) => (typeof value === 'string' ? value.toLowerCase() : value),
    project: (value) => (typeof value === 'string' ? normalizeProject(value) : value),
  },
}

/** A row's key from the path segment, which Feathers hands over still percent-encoded. Decoded once; a malformed escape is a 400. */
const keyOf = (id: string): string => {
  let key: string
  try {
    key = decodeURIComponent(id)
  } catch {
    throw new BadRequest('The row key is not valid percent-encoding')
  }
  // The same id rule as GET /api/rows/{id}/log: a non-key is a 400, an unknown key a 404.
  if (!RowIdSchema.safeParse(key).success) throw new BadRequest('A row id is a subject key such as story:owner/repo#7')
  return key
}

/**
 * A reader of the remote environment a subject's newest undismissed launch ran on, as the bridge's `ledger.latest` reads it (newest undismissed by `createdAt`, the later record winning a tie; wire-automation.ts `launchEnvironmentFor`);
 * null for a local launch and a subject that never launched. A merged record carries `environmentId`; one with launch args reads them as the bridge does.
 */
/** reqts/reviewer-nudge-72h.md: when the hub's reminder went out on a PR subject, from one pass over the ledger's automation records on the first PR row asked. A failed post (a record with a value) reads as none. */
const reviewerNudgeIndexOf = (automation: readonly AutomationRecord[]): ((subject: SubjectKey) => string | null) => {
  let at: Map<string, string> | undefined
  return (subject) => {
    at ??= new Map(automation.flatMap((r) => (r.rule === 'reviewer-nudge' && r.value === null ? [[r.threadId, r.at] as const] : [])))
    return at.get(subject) ?? null
  }
}

const launchEnvironmentIndexOf = (ledger: LedgerSnapshot): ((subject: SubjectKey) => string | null) => {
  // docketship#2873: one pass over the launches per compute; the rows read their subject's newest launch from the map instead of each scanning every launch.
  const newest = new Map<SubjectKey, LedgerSnapshot['launches'][number]>()
  for (const launch of ledger.launches) {
    if (launch.dismissedAt !== null) continue
    const held = newest.get(launch.subjectKey)
    if (held === undefined || launch.createdAt >= held.createdAt) newest.set(launch.subjectKey, launch)
  }
  return (subject) => {
    const launch = newest.get(subject)
    if (launch === undefined) return null
    const reported = launch.environmentId !== undefined && launch.environmentId !== 'local' ? launch.environmentId : undefined
    return reported ?? environmentIdOfArgs(launch.args) ?? null
  }
}

/** Between the phases of one compute the event loop serves what waits (a press, a socket frame), so a compute of seconds is not one block. */
const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

const SnoozeDataSchema = z.object({ until: z.string().nullable().optional() }).passthrough()
const BindDataSchema = z.object({ threadId: z.string().trim().min(1) }).passthrough()

export const createRowsService = (deps: RowsDeps) => {
  const now = deps.now ?? (() => new Date())
  const derive = deps.derive ?? deriveRows
  const rowCache = createRowCache()
  // docketship#2873: the live feed recomputes about once a second while threads run. The page rows of the last compute are kept with what each read, so a compute builds, clones and freezes only
  // the rows whose inputs moved, and each graph is classified once while it and its epic prefixes hold.
  // docketship#2935: the held rows share their strings with the rows they were built from (`frozenCopy`), where `structuredClone` copied each one.
  const pageReuse = createPageRowReuse(frozenCopy)
  const withCarriedLessons = createCarriedLessons(frozenCopy)
  const pageDetails = createPageDetailsCache()
  /** The queue decoration and the role gate copy a row to change its presentation; a copy whose derived row and presentation are as before is the copy of the last compute. */
  let presented = new Map<SubjectKey, { base: Row; presentation: string; row: Row }>()
  const steadyPresented = (base: readonly Row[], shown: readonly Row[]): Row[] => {
    const next = new Map<SubjectKey, { base: Row; presentation: string; row: Row }>()
    const out = shown.map((row, i) => {
      const from = base[i]
      if (from === undefined || row === from) return row
      const presentation = JSON.stringify(row.presentation)
      const held = presented.get(row.key)
      const kept = held !== undefined && held.base === from && held.presentation === presentation ? held.row : row
      next.set(row.key, { base: from, presentation, row: kept })
      return kept
    })
    presented = next
    return out
  }
  const answerWaitMs = deps.answerWaitMs ?? 750
  /**
   * docketship#182: an answer from a background read (a closed subject, a stale check, an ask rewrite, a recommendation pick) forces a compute that reads it. An answer that lands while a compute runs
   * waits that compute out first: `current(true)` alone hands back the running compute, which read the store before the answer, so the card would wait for an unrelated change.
   */
  const recomputeForAnswer = (): void => {
    const recompute = (): Promise<PageRow[]> => {
      if (held !== undefined) held.validUntil = Number.NEGATIVE_INFINITY
      return current(true)
    }
    const running = computing?.run
    void (running === undefined ? recompute() : running.then(() => undefined, () => undefined).then(recompute)).then(() => undefined, () => undefined)
  }
  // docketship#4067: a card whose issue or PR GitHub reports closed leaves needs-you at the next compute, so a change forces one.
  const cardRefresh = deps.cardState === undefined ? undefined : createCardRefresh({ readState: deps.cardState, now: () => now().getTime(), onChange: () => recomputeForAnswer(), warn: (message) => deps.log?.(message) })
  const staleChecker = deps.workflowChange === undefined ? undefined : createStaleChecker({ readChange: deps.workflowChange, now: () => now().getTime(), onChange: () => recomputeForAnswer(), warn: (message) => deps.log?.(message) })
  const askRewrite = deps.askRewrite === undefined ? undefined : createAskRewrite({ call: deps.askRewrite, now: () => now().getTime(), onChange: () => recomputeForAnswer(), warn: (message) => deps.log?.(message) })
  const recommendationPick = deps.recommendationPick === undefined ? undefined : createRecommendationPick({ call: deps.recommendationPick, now: () => now().getTime(), onChange: () => recomputeForAnswer(), warn: (message) => deps.log?.(message) })
  const cardReason = deps.cardReason === undefined || recommendationPick === undefined ? undefined : createCardReason({ call: deps.cardReason, pickOf: (read) => recommendationPick.get(read), now: () => now().getTime(), onChange: () => recomputeForAnswer(), warn: (message) => deps.log?.(message) , owner: currentOwner })
  const cardExtract = deps.cardExtract === undefined ? undefined : createCardExtract({ call: deps.cardExtract, now: () => now().getTime(), onChange: () => recomputeForAnswer(), warn: (message) => deps.log?.(message), owner: currentOwner })
  let held: { stamp: string; validUntil: number; rows: PageRow[]; core: ReadonlyMap<string, Row>; byKey: ReadonlyMap<string, PageRow>; running: number } | undefined
  /** How many times the mirror's change log has shown a new entry: a write by another reader of the same state store (the bridge's picker source) moves it. */
  let logSeen = 0
  let logCursor: string | null = null
  /** The queue as the last stamp read it, so the derive that follows decorates with the keys the stamp covers. */
  let queueKeys: readonly string[] = []
  /** The viewer as the last stamp read it; the stamp carries it, so the rows held under it are the ones that viewer sees. */
  let viewerNow: Viewer | null = null
  /** The fix notes and projects as the last stamp read them, for the same reason. */
  let fixNotesNow: ReadonlyMap<SubjectKey, string> = new Map()
  /** docketship#5438: the launch runner's slot limits as the last stamp read them, so the notes built after it match the stamp. */
  let fixSlotsNow: FixSlots | null = null
  /** docketship#145: the `fixSlotsVersion` the held `fixSlotsNow` was read under. */
  let fixSlotsRead: { version: number | string } | undefined
  let projectsNow: ReadonlyArray<{ dir: string; repo: string }> = []
  /** docketship#2161: the machines' T3 environment ids, the repos whose last read failed and the autostart allowlist, as the last stamp read them. */
  let t3EnvironmentsNow: Record<string, string> = {}
  let problemsNow: unknown = []
  let autostartNow: readonly string[] | null = null
  let connectedNow: string[] = []

  /** docketship#2867: whether the last read of the mirror's change log failed, so an outage logs once and the recovery logs once. */
  let changeLogDown = false
  let threadListDown = false
  const stampOf = async (): Promise<string> => {
    // A change log the store cannot answer holds no news for the hub: it keeps its cursor and the rows it has (the SQLite snapshot), and reads the log again on the next stamp.
    const entries = await deps.github.mirror.readAfter(logCursor).then(
      (read) => {
        if (changeLogDown) deps.log?.('rows: the mirror change log answers again')
        changeLogDown = false
        return read
      },
      (error: unknown) => {
        if (!changeLogDown) deps.log?.(`rows: the mirror change log was not read, the rows keep the snapshot the hub holds: ${error instanceof Error ? error.message : String(error)}`)
        changeLogDown = true
        return []
      },
    )
    const last = entries.at(-1)
    if (last !== undefined) {
      logCursor = last.cursor
      logSeen += entries.length
    }
    const ledger = deps.ledgerVersion?.() ?? (deps.ledger === undefined ? 0 : JSON.stringify(deps.ledger()))
    const policy = deps.policyVersion?.() ?? (deps.policy === undefined ? 0 : JSON.stringify(deps.policy()))
    queueKeys = (await deps.startQueue?.()) ?? []
    viewerNow = (await deps.viewer?.()) ?? null
    fixNotesNow = deps.fixNotes?.() ?? new Map()
    const slotsVersion = deps.fixSlotsVersion?.()
    if (slotsVersion === undefined || fixSlotsRead?.version !== slotsVersion) {
      fixSlotsNow = deps.fixSlots?.(now()) ?? null
      fixSlotsRead = slotsVersion === undefined ? undefined : { version: slotsVersion }
    }
    projectsNow = deps.projects?.() ?? []
    t3EnvironmentsNow = deps.threads.t3EnvironmentIds?.() ?? {}
    problemsNow = [[...deps.github.laggingRepos()].sort(), [...deps.github.unreadableRepos()].sort()]
    autostartNow = deps.autostartRepos?.() ?? null
    connectedNow = deps.threads.connected?.() ?? []
    // The epic prefixes move with a repo's develop commit, which no counter above sees; the bridge's reader answers from a cache keyed by that commit's sha, so this read is a ref lookup.
    const prefixes = (deps.epicPrefixes === undefined ? [] : [...deps.github.repos()].sort().map((repo) => [repo, [...(deps.epicPrefixes?.(repo) ?? [])]]))
    return JSON.stringify([deps.lessons?.version() ?? 0, deps.github.version(), logSeen, deps.threads.version(), ledger, policy, queueKeys, viewerNow, [...fixNotesNow], fixSlotsNow, projectsNow, prefixes, t3EnvironmentsNow, problemsNow, autostartNow, deps.disabledRepos?.() ?? [], connectedNow, deps.fixPath === true, deps.incremental?.version?.() ?? 0])
  }

  /**
   * docketship#2161: the bridge's `fixSkipNotes` over what the hub holds. The thread cap is unbounded here, so a row that would launch reads `PICKED_NOTE`, which is dropped: whether it launches is the bridge's slot limit.
   * No notes when GitHub has a problem, as the bridge's `fixInputFor` returns none then.
   */
  const sharedFixNotes = (at: Date, rows: Parameters<typeof fixSkipNotes>[0]['rows'], github: GithubSnapshot, ledger: LedgerSnapshot, threads: readonly ThreadFacts[], policy: PolicySnapshot, heldThreads: readonly HeldThread[], fixRecordsOf: FixRecordsOf | undefined): FixRead => {
    // The bridge's `fixInputFor` gates: no notes with no fix launcher (the hub's fix path is `allowCommands`), with T3 unreachable (no agent connected), or on a GitHub problem.
    if (github.problem !== null || deps.fixPath !== true || connectedNow.length === 0) return { notes: new Map(), heldRelaunches: new Map() }
    // The bridge's `reachableRows`: a row whose thread sits on a machine that is gone (stale) is left out, as `threadReachable` reads it for the row.
    const stale = new Set(heldThreads.filter((thread) => thread.stale === true).map((thread) => thread.threadId))
    const reachable = rows.filter((row) => { const threadId = currentThreadIdOf(row); return threadId === null || !stale.has(threadId) })
    const waiting = new Set(queueKeys)
    const list = autostartNow
    const endings = fixEndings(threads, fixRecordsOf ?? ledger.automation)
    const heldRelaunches = new Map<SubjectKey, string>()
    const notes = fixSkipNotes({
      rows: reachable,
      issues: github.issues,
      prs: github.prs,
      policyOf: (repo) => {
        const own = policy.repos[repo.toLowerCase()]
        return list === null ? own : { autostart: listedAutostart(own?.autostart, list, repo).autostart }
      },
      // docketship#5438: with the launch runner's limits a picked row that no slot reaches names the limit; without them every picked row reads `PICKED_NOTE`, which is dropped below.
      maxThreads: fixSlotsNow?.maxThreads ?? Number.POSITIVE_INFINITY,
      ...(fixSlotsNow === null ? {} : { slotBudget: fixSlotsNow.slotBudget }),
      ...(fixSlotsNow?.hold == null ? {} : { slotHold: fixSlotsNow.hold }),
      queued: (key) => waiting.has(key),
      automation: ledger.automation,
      ...(fixRecordsOf === undefined ? {} : { fixRecordsOf }),
      launches: ledger.launches,
      envs: github.envs,
      fixEnding: endings.note,
      fixLost: endings.lost,
      fixSettled: endings.settled,
      fixNewest: endings.newest,
      fixWaitedOnMergeHold: endings.waitedOnMergeHold,
      fixWaitedOnChecks: endings.waitedOnChecks,
      fixCancelledRun: endings.cancelledRun,
      // docketship#4551: the retry the hub's fix retries would make, read for the note only: a retry held by a Fix launch limit names that limit.
      retryDue: fixRetryReader(threads, fixRecordsOf ?? ledger.automation, github.envs),
      mergeHoldOf: (repo) => policy.repos[repo.toLowerCase()]?.mergeHold,
      onHeldRelaunch: (key, holds) => void heldRelaunches.set(key, holds),
      fixSkipChecksOf: (repo) => policy.repos[repo.toLowerCase()]?.fixSkipChecks ?? DEFAULT_FIX_SKIP_CHECKS,
      ...(deps.rerunsChecks === true ? { rerunsChecks: true } : {}),
      now: at,
    })
    return { notes: new Map([...notes].filter(([, note]) => note !== PICKED_NOTE)), heldRelaunches }
  }

  /**
   * The hub's one observation of the row log: the core rows of each derive (before the queue decoration and the role gate), from a full derive or the incremental one, so every hub that serves rows
   * logs its transitions, whether or not it builds an automation class. Needs `deps.rowLog` or `deps.writes`. A log write never fails the compute.
   */
  const logCore = (rows: readonly Row[]): void => {
    try {
      (deps.rowLog ?? deps.writes)?.observeCore(rows)
    } catch (error) {
      deps.log?.(`rows: the row log did not take the derived rows: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const compute = async (at: Date): Promise<{ rows: PageRow[]; validUntil: number; core: ReadonlyMap<string, Row>; byKey: ReadonlyMap<string, PageRow>; running: number }> => {
    // The mirror's records move only with the stamp's GitHub counters, so a recompute for a thread or ledger change reuses the graphs of the last read.
    const { github, graphs } = await readGithubSnapshot(deps.github, deps, at)
    await yieldToLoop()
    // docketship#2867: with the incremental derive the rows come from the hub store, and the thread list only decorates them. A list the state store cannot answer decorates nothing, the rows still serve, and the compute below expires at once so the next read asks again.
    let threadsDown = false
    const heldThreads = await deps.threads.list().catch((error: unknown) => {
      if (deps.incremental === undefined) throw error
      threadsDown = true
      if (!threadListDown) deps.log?.(`rows: the thread list was not read, the rows serve without thread facts until it answers: ${error instanceof Error ? error.message : String(error)}`)
      return []
    })
    if (!threadsDown && threadListDown) deps.log?.('rows: the thread list answers again')
    threadListDown = threadsDown
    const threads = heldThreads.map(threadFactsOf)
    const ledger = deps.ledger?.() ?? EMPTY_LEDGER
    const derived = deps.incremental === undefined ? derive({ github, t3: { threads, problem: null }, ledger, policy: deps.policy?.() ?? EMPTY_POLICY }, at, rowCache) : await (deps.incremental.derivedStored ?? deps.incremental.derived)()
    logCore(derived.rows)
    await yieldToLoop()
    // Rows change with the clock alone at `nextChangeAt` (a stall limit, a snooze) and when a deferred story's day ends (the issue facts read the clock too).
    const factsUntil = validUntil(github.issues, at)
    const rowsUntil = derived.nextChangeAt === null ? Number.POSITIVE_INFINITY : Date.parse(derived.nextChangeAt)
    const waiting = new Set(queueKeys)
    const queue = { has: (key: string): boolean => waiting.has(key), keys: (): string[] => [...queueKeys], total: queueKeys.length }
    const queued = decorateQueuedRows(derived.rows, queue)
    const gated = steadyPresented(derived.rows, deps.roleGate === undefined ? queued : gateRows(queued, deps.roleGate))
    const byThread = new Map(heldThreads.map((thread) => [thread.threadId, thread]))
    const projects = projectsNow
    const automation = deps.incremental?.automation?.()
    const { notes, heldRelaunches }: FixRead = deps.fixNotes === undefined && deps.policy !== undefined ? sharedFixNotes(at, derived.rows, github, ledger, threads, deps.policy(), heldThreads, automation === undefined ? undefined : (key) => automation.fixRecordsOf(key)) : { notes: fixNotesNow, heldRelaunches: new Map() }
    const lagging = deps.github.laggingRepos()
    const unreadable = deps.github.unreadableRepos()
    // docketship#3032: with the incremental derive the stale notes and the fix endings read the records of the subjects they ask for from the driver's index; without it, one pass over the ledger's automation records builds a map.
    const staleNoteOf = automation === undefined ? staleNoteIndexOf(ledger.automation) : (subject: string): string | null => automation.staleNoteOf(subject)
    const launchEnvironmentOf = launchEnvironmentIndexOf(ledger)
    // reqts/reviewer-nudge-72h.md: with the incremental derive a PR row reads its own subject's records from the driver's index; without it, one pass over the ledger builds a map on the first PR row asked.
    const reviewerNudgeAtOf = automation === undefined ? reviewerNudgeIndexOf(ledger.automation) : (subject: string): string | null => automation.reviewerNudgeAt(subject)
    // docketship#4481: the story rows whose Run step a post-merge run waits on; each reads the records of the PR its step names, from the driver's index when there is one. docketship#4798: and the day-old waits with no Run step.
    // docketship#4536: the lookup matches any case of the repo in the subject (the Run step's repo is owner-written, a GitHub repo name is not).
    const prRecords = new Map<string, AutomationRecord[]>()
    const recordsOfSubject = (subject: string): readonly AutomationRecord[] => {
      if (automation !== undefined) return automation.ofThreadsAnyCase([subject])
      if (prRecords.size === 0) for (const r of ledger.automation) prRecords.set(r.threadId.toLowerCase(), [...(prRecords.get(r.threadId.toLowerCase()) ?? []), r])
      return prRecords.get(subject.toLowerCase()) ?? []
    }
    const { waits: deployWaits, nextChangeAt: deployWaitDue } = withNoStepDeployWaits({ stepped: deployWaitsOf({ issues: github.issues, recordsOf: recordsOfSubject }), issues: github.issues, recordsOf: recordsOfSubject, now: at })
    const threadUrlFor = deps.threadUrlFor ?? ((threadId: string): string | null => {
      const machineId = byThread.get(threadId)?.machineId
      const environmentId = machineId === undefined ? undefined : t3EnvironmentsNow[machineId]
      return environmentId === undefined ? null : threadUrl(environmentId, threadId)
    })
    // docketship#182: the cards that carry a recommendation read, taken before `buildPageRows` drops the reads from the served rows.
    const policyNow = deps.policy?.() ?? EMPTY_POLICY
    let pickCards: PageRow[] = []
    const rows = buildPageRows({
      rows: gated,
      ...(deployWaits.size === 0 ? {} : { deployWaits }),
      ...(cardRefresh === undefined ? {} : { live: cardRefresh.live() }),
      ...(staleChecker === undefined ? {} : { stale: staleChecker.stale() }),
      ...(deps.approvedCards === undefined ? {} : { approvedCards: deps.approvedCards() }),
      ...(askRewrite === undefined ? {} : { askRewriteOf: (ask: string) => askRewrite.get(ask) }),
      ...(recommendationPick === undefined ? {} : { recommendationPickOf: (read) => recommendationPick.get(read), cardInsightOf: (read) => recommendationPick.insight(read), onRecommendationReads: (cards) => { pickCards = cards } }),
      ...(cardReason === undefined ? {} : { cardReasonOf: (read) => cardReason.get(read) }),
      ...(cardExtract === undefined ? {} : { cardExtractOf: (target) => cardExtract.get(target) }),
      github,
      project: (repo) => projectOfRepo(projects, repo),
      threadUrlFor,
      // The label of the machine whose agent holds the thread; a thread no agent lists yet (a launch just made) names none. The bridge also names none when it has no remote environment; the hub always has machines.
      threadMachineFor: (threadId) => {
        const machineId = byThread.get(threadId)?.machineId
        return machineId === undefined ? null : (deps.machineLabel?.(machineId) ?? machineId)
      },
      // The bridge (wire-automation.ts `threadReachable`) asks whether its own T3 has an environment for the thread's machine, because it sends Reply, Settle and Stop through T3. The hub sends them
      // through the agent link of the machine that holds the thread, so the question here is whether that link is up: a stale thread's machine is disconnected. Both answer true for a thread no other machine lists.
      threadReachable: (threadId) => byThread.get(threadId)?.stale !== true,
      launchEnvironmentFor: launchEnvironmentOf,
      fixNoteFor: (subject) => notes.get(subject) ?? null,
      heldRelaunchFor: (subject) => heldRelaunches.get(subject) ?? null,
      // docketship#2610: `issue-stale` marks an issue with a `heal:issue-stale` record on its story subject; an epic row reads the same record.
      reviewerNudgeAtFor: reviewerNudgeAtOf,
      staleNoteFor: (subject) => staleNoteOf(subject.startsWith('epic:') ? `story:${subject.slice('epic:'.length)}` : subject),
      ...(deps.threadRecordsFor === undefined ? {} : { threadRecordsFor: deps.threadRecordsFor }),
      laggingRepos: lagging,
      unreadableRepos: unreadable,
      now: at,
      threads,
      details: createPageDetails({ graphs: () => graphs, known: (repo) => deps.epicPrefixes?.(repo) }, pageDetails),
      approvalsOf: (repo) => policyNow.repos[repo.toLowerCase()]?.approvals,
      ...(viewerNow === null ? {} : { viewer: viewerNow }),
      reuse: pageReuse,
    })
    // docketship#4067: the checks of GitHub the cards need (a closed subject, a changed workflow) are read after the rows are built; an answer that changes a card forces the next compute.
    cardRefresh?.sync(rows)
    staleChecker?.sync(staleCandidates(rows, github.prs))
    askRewrite?.sync(rows)
    recommendationPick?.sync(pickCards)
    cardReason?.sync(pickCards)
    cardExtract?.sync(rows)
    await yieldToLoop()
    // Held frozen, so a request hands the rows out without a copy: each row is cloned and frozen once, when a compute builds it (`pageReuse`), and a row whose inputs held is the same frozen object.
    // docketship#4304: a repo on the autostart list that is switched off gets a card of its own. The card is no issue, so it joins after the GitHub checks above. docketship#4075: a lesson's row joins there too.
    const lessonCards = lessonRows(deps.lessons?.facts() ?? [], { now: at.getTime(), project: (repo) => projectOfRepo(projects, repo), threadUrlFor, policy: (repo) => lessonPolicyOf(policyNow, repo), autoPromotes: (repo) => deps.lessons?.autoPromotes(repo) === true })
    const frozen = await withRepoOffCards([...withCarriedLessons(rows, deps.lessons, at.getTime(), (repo) => lessonPolicyOf(policyNow, repo)), ...lessonCards.rows.map((row) => frozenCopy(row))].map(withNightlyRetry(at)).concat(readyApprovalCards(rows)))
    // docketship#2776: the count and the key lookup a launch press reads, made once per compute with the held rows, so a press lists no rows.
    return { rows: frozen, validUntil: threadsDown ? at.getTime() : Math.min(factsUntil, rowsUntil, lessonCards.nextChangeAt, deployWaitDue), core: new Map(derived.rows.map((row) => [row.key, row])), byKey: new Map(frozen.map((row) => [row.key, row])), running: runningThreadCount(frozen) }
  }

  /**
   * The listed rows: every non-hidden row of the last derive, in subject-key order. Callers copy before they hand a row out.
   *
   * One compute runs at a time. While one runs, or when one finished less than `minRecomputeMs` ago, a read with rows already held gets them (stale-while-revalidate) and one recompute for the latest stamp
   * follows. A read with nothing held waits for the running compute, or starts it.
   */
  const cardCheck = createCardCheck(deps.log)
  /** docketship#4304: appends the repo-off cards to the rows of one compute. */
  /** The nightly review's one question per repo, from its newest report and the live rows. */
  const readyApprovalCards = (rows: readonly PageRow[]): PageRow[] => {
    const hooks = deps.statusReviewCard
    return hooks === undefined ? [] : readyApprovalRows(hooks.reports(), hooks.records(), rows).map((row) => frozenCopy(row))
  }
  /** While the nightly review runs, a start that failed waits on it and asks the owner nothing. */
  const withNightlyRetry = (at: Date): ((row: PageRow) => PageRow) => {
    const hooks = deps.statusReviewCard
    if (hooks === undefined || !reviewIsLive(hooks.reports(), at)) return (row) => row
    return (row) => (isRetriedNightly(row) ? frozenCopy(awaitingRetry(row)) : row)
  }
  const withRepoOffCards = async (rows: PageRow[]): Promise<PageRow[]> => {
    const autostart = deps.autostartRepos?.() ?? null
    if (autostart === null || autostart.length === 0) return rows
    const off = new Set((deps.disabledRepos?.() ?? []).map((repo) => repo.toLowerCase()))
    const stranded = autostart.filter((repo) => off.has(repo.toLowerCase()))
    if (stranded.length === 0) return rows
    const at = await deps.repoOffAt?.()
    const names = new Map(deps.github.repos().map((repo) => [repo.toLowerCase(), repo]))
    // Only a switch-off that asked for a reminder recorded its instant; a repo the owner turned off by its own switch raises nothing.
    const facts = stranded.flatMap((repo) => { const offAt = at?.get(repo.toLowerCase()) ?? ''; return offAt === '' ? [] : [{ repo: names.get(repo.toLowerCase()) ?? repo, offAt }] })
    return [...rows, ...repoOffRows(facts).map((row) => frozenCopy(row))]
  }
  let computing: { stamp: string; run: Promise<PageRow[]> } | undefined
  let failed: { stamp: string; error: unknown; until: number } | undefined
  let computedAt = Number.NEGATIVE_INFINITY
  let trailing: ReturnType<typeof setTimeout> | undefined
  const minRecomputeMs = deps.minRecomputeMs ?? 0
  const computeRestRatio = deps.computeRestRatio ?? 0
  /** docketship#265: how long the last compute took, from its start to its end, yields included. */
  let lastComputeMs = 0
  /** The fewest ms from the end of the last compute to the start of an unforced one: `minRecomputeMs`, or `computeRestRatio` times the last compute's length when that is longer. */
  const restMs = (): number => Math.max(minRecomputeMs, computeRestRatio * lastComputeMs)
  const startCompute = (stamp: string, at: Date): Promise<PageRow[]> => {
    const started = performance.now()
    const run = compute(at).then(
      (next) => {
        held = { stamp, ...next }
        cardCheck.run(next.rows)
        failed = undefined
        // #2763: the first rows are out; a restarted hub's startup derive may run now.
        deps.incremental?.release?.()
        return next.rows
      },
      (error: unknown) => {
        failed = { stamp, error, until: at.getTime() + FAILED_RETRY_MS }
        throw error
      },
    )
    const entry = { stamp, run }
    computing = entry
    void run.then(() => undefined, () => undefined).then(() => {
      computedAt = performance.now()
      lastComputeMs = computedAt - started
      if (computing === entry) computing = undefined
    })
    return run
  }
  /** One recompute for the latest stamp after the compute that is running (or the minimum interval) ends. Many reads in that window arm one timer. */
  const armTrailing = (): void => {
    if (trailing !== undefined) return
    const wait = computing === undefined ? Math.max(0, restMs() - (performance.now() - computedAt)) : Math.max(25, restMs())
    trailing = setTimeout(() => {
      trailing = undefined
      if (computing !== undefined) return armTrailing()
      void current().then(() => undefined, () => undefined)
    }, wait)
    trailing.unref()
  }
  const current = async (force = false): Promise<PageRow[]> => {
    const at = now()
    const stamp = await stampOf()
    if (held !== undefined && held.stamp === stamp && at.getTime() < held.validUntil) return held.rows
    // A failed derive is kept for a few seconds under its stamp, and concurrent requests share one compute, so a failing derive does not rerun on every request.
    if (failed !== undefined && failed.stamp === stamp && at.getTime() < failed.until) throw failed.error
    if (!force && held !== undefined && (computing !== undefined || performance.now() - computedAt < restMs())) {
      armTrailing()
      return held.rows
    }
    return computing?.run ?? startCompute(stamp, at)
  }
  /**
   * The rows a press reads: the held rows when there are any, with a recompute started in the background, so a press never waits for a derive (docketship hub saturation, 2026-11-09). Before the first derive
   * there is nothing held and the press waits for it.
   */
  let refreshing = false
  const heldOrCurrent = async (): Promise<PageRow[]> => {
    if (held === undefined) return current()
    if (!refreshing) {
      refreshing = true
      void current().then(() => undefined, () => undefined).then(() => { refreshing = false })
    }
    return held.rows
  }
  /** The held state a launch press reads (the count and the by-key map); the first press before any derive waits for it, as `heldOrCurrent` does. */
  const heldOrCurrentState = async (): Promise<NonNullable<typeof held>> => {
    await heldOrCurrent()
    if (held === undefined) throw new Unavailable('The hub has derived no rows yet')
    return held
  }
  /** The row a verb answers with after its write: a recompute that holds the write when one lands within `answerWaitMs`, else the held row. The write has happened either way. */
  const afterWrite = async (): Promise<PageRow[]> => {
    if (held === undefined) return current()
    // A compute that began before the write cannot hold it: wait that one out, then read for the latest stamp.
    const waited = (async () => { await computing?.run.then(() => undefined, () => undefined); return current(true) })()
    waited.catch(() => undefined)
    return Promise.race([waited, new Promise<PageRow[]>((resolve) => { setTimeout(() => resolve(held?.rows ?? []), answerWaitMs).unref() })])
  }

  // docketship#2229: the ledger and queue verbs. Each writes the shared store through `deps.writes`, reads the store again, and answers with the row as it then stands.
  const writer = (what: string): RowWrites => {
    if (deps.writes === undefined) throw new NotImplemented(`This hub has no shared store to write ${what} to`)
    return deps.writes
  }
  /** A needs card the owner flagged stays out of `needs-you` while its source hash matches the one stored; a changed source shows it again. Read from the shared set, so every device agrees. */
  const withoutFlagged = async (rows: PageRow[]): Promise<PageRow[]> => {
    const flagged = deps.githubWrites?.flagged
    if (flagged === undefined || !rows.some((row) => row.presentation.section === 'needs-you')) return rows
    const hashes = await flagged.hashes()
    return rows.filter((row) => row.presentation.section !== 'needs-you' || hashes[row.key] === undefined || hashes[row.key] !== flagHashOf(row))
  }
  const keyFromParams = (params: Params): string => {
    const id: unknown = 'recordId' in params ? params.recordId : undefined
    if (typeof id !== 'string' || id === '') throw new BadRequest('This method needs a row id: POST /api/rows/{id}:<verb>')
    return keyOf(id)
  }
  /** docketship#2292: a row that is not there is a 404 once the hub has read its repo, and a 503 while it has read nothing of it (the bridge's "rows still loading", PICKER-70). */
  const missingRow = async (key: string): Promise<Error> => {
    const repo = /^[a-z]+:([^#@]+)[#@]/.exec(key)?.[1]
    if (repo !== undefined && deps.github.repos().some((served) => served.toLowerCase() === repo.toLowerCase()) && (await deps.github.mirror.meta(repo)) === null) return new Unavailable(`rows still loading: the hub has read nothing of ${repo} yet`)
    return new NotFound(`No row ${key}`)
  }
  const pageRowOf = async (key: string, afterWrite_ = false): Promise<PageRow> => {
    const row = (await (afterWrite_ ? afterWrite() : heldOrCurrent())).find((candidate) => candidate.key === key)
    if (row === undefined) throw await missingRow(key)
    return row
  }
  const coreRowOf = async (key: string): Promise<Row> => {
    await heldOrCurrent()
    const row = held?.core.get(key)
    if (row === undefined) throw await missingRow(key)
    return row
  }
  /** The row after a write: the shared store is read again first, so the derive holds the write. */
  const answer = async (key: string, params: Params): Promise<PageRow> => {
    await deps.settle?.()
    const row = await pageRowOf(key)
    return params.provider === undefined ? structuredClone(row) : row
  }
  const launchesOf = (ledger: LedgerSnapshot, subject: SubjectKey): LaunchRecord[] => [...ledger.launches, ...(ledger.foreign ?? [])].filter((launch) => launch.subjectKey === subject)
  /** The bridge's rule (actions.ts, `dismiss`): the row's failed launch, else the newest undismissed launch that carries an error. */
  const failedLaunchOf = (row: Row, ledger: LedgerSnapshot): LaunchRecord | undefined => {
    const failed = row.state.kind === 'busy' && row.state.work.kind === 'failed' ? row.state.work.launch.threadId : undefined
    const launches = launchesOf(ledger, row.key)
    if (failed !== undefined) return launches.find((launch) => launch.threadId === failed)
    const open = launches.filter((launch) => launch.dismissedAt === null).sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))[0]
    return open !== undefined && open.errorCode !== null ? open : undefined
  }
  const repoLock = deps.repoLock ?? createRepoLock()
  const bindTo = async (subject: string, threadId: string): Promise<{ bound: boolean; row: PageRow }> => {
    const writes = writer('a binding')
    await deps.settle?.()
    const page = (await heldOrCurrent()).find((candidate) => candidate.key.toLowerCase() === subject.toLowerCase())
    if (page === undefined) throw new NotFound(`No row ${subject}`)
    const known = new Map((await deps.threads.list()).map((thread) => [thread.threadId, thread]))
    const merged = (): LedgerSnapshot => deps.ledger?.() ?? EMPTY_LEDGER
    const core = held?.core.get(page.key)
    const result = await bindThread(
      {
        ledger: {
          // A refused write means the set holds the thread already; the shared store is read again so the answer names its subject.
          adopt: async (threadId, key) => {
            if (await writes.adopt(threadId, key)) return true
            await deps.settle?.()
            return false
          },
          get: (threadId) => {
            const bound = merged().adopted[threadId]
            return bound !== undefined ? { subjectKey: bound } : [...merged().launches, ...(merged().foreign ?? [])].find((launch) => launch.threadId === threadId)
          },
          latest: (key) => launchesOf(merged(), key).filter((launch) => launch.dismissedAt === null).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0],
        },
        t3: { shell: async () => ({ threads: [...known.values()].map((thread) => ({ id: thread.threadId, archivedAt: thread.archivedAt, settledAt: thread.settledAt })) }) },
        now: () => now().toISOString(),
        ...(core === undefined ? {} : { rowThread: () => currentThreadIdOf(core) }),
      },
      threadId,
      page.key,
    )
    if (!result.ok) {
      if (result.status === 404) throw new NotFound(result.reason)
      throw new Conflict(result.reason)
    }
    await deps.settle?.()
    return { bound: result.bound, row: await pageRowOf(page.key, true) }
  }

  /** The rows the last `changes` call (or `rebase`) saw. The array is the frozen held one, so this keeps a reference, not a copy. */
  let published: PageRow[] | undefined

  const service = {
    /** #2364: every core row of the last derive (before the queue decoration and the role gate), for the wall frame's supply and usage reads. */
    async coreRows(): Promise<Row[]> {
      await current()
      return [...(held?.core.values() ?? [])]
    },
    /**
     * The core rows of the last derive, each in the section the hub serves it in: a needs-you card that `withServedNeeds` moved to waiting (no recommendation, a Red PR named, a missing issue named) reads waiting here too.
     * The Epics card's story state reads these, so it says "needs you" for exactly the rows the Needs me list holds.
     */
    async servedCoreRows(): Promise<Row[]> {
      await current()
      return [...(held?.core.values() ?? [])].map((row) => {
        const served = held?.byKey.get(row.key)
        return row.presentation.section === 'needs-you' && served !== undefined && served.presentation.section !== 'needs-you' ? { ...row, presentation: served.presentation } : row
      })
    },
    /**
     * STL-12: derives now when anything the rows read has changed (past `minRecomputeMs`), which logs the transitions; reads no rows out. Before the first derive it does nothing: the first read (or the incremental
     * derive's start) makes the first look, and a derive started earlier would hold rows a press then reads before the threads that connect after the hub starts.
     */
    async observe(): Promise<void> {
      if (held === undefined) return
      // docketship#265: with a rest set, the observer's derive waits out the rest like any unforced read, and the trailing recompute it arms logs the transitions; forced, a compute longer than the
      // observer's 1 s interval started again as soon as it ended, and the hub's main thread never idled.
      await current(computeRestRatio === 0)
    },
    /** docketship#2873: how many page rows the last compute built, of how many it held; the rest were the same objects as the compute before. */
    lastBuild: (): { built: number; rows: number } => ({ built: pageReuse.built, rows: held?.rows.length ?? 0 }),
    /** #2631: the epoch millisecond at which the held rows change with the clock alone (a stall limit, a snooze end); undefined when none does or no derive has run. */
    wakeAt: (): number | undefined => (held === undefined || !Number.isFinite(held.validUntil) ? undefined : held.validUntil),
    /** The message of the last derive's failure, or null when the last derive worked or none ran. Reads no state. */
    /** reqts/card-contract.md: the card contract check of the last compute's needs-you cards. */
    cards: cardCheck.health,
    lastError: (): string | null => (failed === undefined ? null : failed.error instanceof Error ? failed.error.message : String(failed.error)),
    /**
     * #2111: the per-row events since the last call: `created` for a new key, `patched` for a key whose row differs, `removed` (the key alone) for a key gone.
     * `current()` re-derives only when the stamp moved, so a call with no change returns the same held array and costs a reference check.
     */
    async changes(): Promise<LiveChange[]> {
      const next = await current()
      const previous = published
      published = next
      if (previous === undefined || previous === next) return []
      const known = new Set(previous.map((row) => row.key))
      const { upsert, remove } = diffPageRows(previous, next)
      return [
        ...upsert.map((row): LiveChange => ({ event: known.has(row.key) ? 'patched' : 'created', data: row })),
        ...remove.map((key): LiveChange => ({ event: 'removed', data: { key } })),
      ]
    },
    /** Reads the current rows (a derive only when the stamp moved) as the baseline, so the next `changes` call reports what moved after this one. */
    async rebase(): Promise<void> {
      published = await current()
    },
    async find(params: Params): Promise<FindPage<Partial<PageRow>>> {
      const found = findPage(await withoutFlagged(await current()), RowsQuerySchema.parse(params.query ?? {}), FIND_OPTIONS)
      // A request over HTTP is serialized and dropped, so it reads the frozen held rows. A call from inside the process (no provider) may edit what it gets, so it gets copies.
      return params.provider === undefined ? { ...found, data: found.data.map((row) => structuredClone(row)) } : found
    },
    /**
     * #2230: the row as a derive now reads it, past the held rows: a verb's admission and role floors read the facts and the policy as they are, not as the last stamp saw them.
     * The stamp is read first so the queue, viewer and ledger the derive uses are current.
     */
    async fresh(id: string): Promise<PageRow> {
      const key = keyOf(id)
      await stampOf()
      const { rows } = await compute(now())
      const row = rows.find((candidate) => candidate.key === key)
      if (row === undefined) throw await missingRow(key)
      return structuredClone(row)
    },
    /** docketship#2231: the core row as a derive reads it now, before the queue decoration and the role gate: Start now admits the op of the queued press on this row, as the bridge's `rowFor` does. */
    async freshCore(id: string): Promise<Row> {
      const key = keyOf(id)
      await stampOf()
      const { core } = await compute(now())
      const row = core.get(key)
      if (row === undefined) throw await missingRow(key)
      return row
    },
    async get(id: string, params?: Params): Promise<PageRow> {
      const key = keyOf(id)
      const row = (await current()).find((candidate) => candidate.key === key)
      if (row === undefined) throw await missingRow(key)
      return params?.provider === undefined ? structuredClone(row) : row
    },
    /** `POST /api/rows/{id}:snooze`: `until` (an ISO time in the future) or none, which snoozes until the row's facts change. */
    async snooze(data: unknown, params: Params): Promise<PageRow> {
      const key = keyFromParams(params)
      // PICKER-55: an unknown row is a 404 before the until is validated.
      const core = await coreRowOf(key)
      const until = SnoozeDataSchema.safeParse(data ?? {})
      if (!until.success) throw new BadRequest('snooze takes an optional until, an ISO time')
      const writes = writer('a snooze')
      const at = until.data.until ?? null
      if (at !== null) {
        const t = Date.parse(at)
        if (Number.isNaN(t)) throw new BadRequest(`until "${at}" is not a date`)
        if (t <= now().getTime()) throw new BadRequest(`until "${at}" is in the past`)
      }
      // The fingerprint is the core's, from the facts this derive holds; a later change to them wakes the row.
      await writes.setSnooze(key, at, fingerprintOf(core.state.facts))
      return answer(key, params)
    },
    async unsnooze(_data: unknown, params: Params): Promise<PageRow> {
      const key = keyFromParams(params)
      const writes = writer('an unsnooze')
      await pageRowOf(key)
      await writes.clearSnooze(key)
      return answer(key, params)
    },
    async dismiss(_data: unknown, params: Params): Promise<PageRow> {
      const key = keyFromParams(params)
      const approvalRepo = repoOfReadyApprovalKey(key)
      if (approvalRepo !== undefined) return answerReadyApproval(approvalRepo, false, params)
      const core = await coreRowOf(key)
      // docketship#2713: a row whose thread holds an open question cannot settle until T3 drops the question, so Dismiss dismisses the question and then settles the thread. The dismissal carries no answer.
      const asking = currentThreadIdOf(await pageRowOf(key))
      if (asking !== null && (await dismissOpenQuestion({ threads: link }, asking))) {
        await threadVerbs.settle(undefined, params)
        return answer(key, params)
      }
      const writes = writer('a dismissal')
      // docketship#2476, as the bridge's `dismiss` (actions.ts, #550): a closed story whose thread the owner has not opened reads "Done, not yet seen", and Dismiss settles that thread.
      if (core.state.kind === 'busy' && core.state.work.kind === 'ended' && core.state.work.unseen === true && core.state.facts.kind === 'closed') {
        await threadVerbs.settle(undefined, params)
        return answer(key, params)
      }
      const record = failedLaunchOf(core, deps.ledger?.() ?? EMPTY_LEDGER)
      if (record === undefined || !(await writes.dismissLaunch(key, record.threadId, now().toISOString()))) throw new Conflict(`no failed launch record on ${key} to dismiss`)
      return answer(key, params)
    },
    async bind(data: unknown, params: Params): Promise<PageRow> {
      const key = keyFromParams(params)
      const parsed = BindDataSchema.safeParse(data ?? {})
      if (!parsed.success) throw new BadRequest('bind needs a threadId string')
      return (await bindTo(key, parsed.data.threadId)).row
    },
    async cancel(_data: unknown, params: Params): Promise<PageRow> {
      const key = keyFromParams(params)
      const writes = writer('a cancel')
      await pageRowOf(key)
      if (!(await writes.cancel(key))) throw new Conflict(`${key} has no queued Start to cancel`)
      return answer(key, params)
    },
    /** docketship#4304: `POST /api/rows/{id}:turn-on` on a repo-off card switches the repo on; the card leaves needs-you with the next derive. */
    async 'turn-on'(_data: unknown, params: Params): Promise<PageRow> {
      const key = keyFromParams(params)
      const repo = repoOfRepoOffKey(key)
      if (repo === undefined) throw new BadRequest(`turn-on works on a repo-off card; ${key} is not one`)
      if (deps.turnRepoOn === undefined) throw new NotImplemented('This hub has no shared store to write the repo switch to')
      const before = await pageRowOf(key)
      await deps.turnRepoOn(repo, params)
      await deps.settle?.()
      const after = (await afterWrite()).find((row) => row.key === key)
      return structuredClone(after ?? { ...before, presentation: { ...before.presentation, section: 'done', actions: [], cleared: { kind: 'other', ref: repo, text: `${repo} is switched back on` } } })
    },
    /** docketship#4075: `POST /api/rows/{id}:promote` on a lesson card opens its rule PR; the row then waits on the PR. */
    async promote(_data: unknown, params: Params): Promise<PageRow> {
      return lessonVerb(params, 'promote', (verbs, id) => verbs.promote(id), (id) => `${id} was promoted`)
    },
    /** docketship#4075: `POST /api/rows/{id}:retire-lesson` retires the card's lesson; the card leaves needs-you. */
    async 'retire-lesson'(_data: unknown, params: Params): Promise<PageRow> {
      return lessonVerb(params, 'retire-lesson', (verbs, id) => verbs.retire(id), (id) => `${id} is retired`)
    },
    async 'move-to-top'(_data: unknown, params: Params): Promise<PageRow> {
      const key = keyFromParams(params)
      const writes = writer('a queue move')
      await pageRowOf(key)
      if (!(await writes.moveToTop(key))) throw new Conflict(`${key} has no queued Start to move`)
      return answer(key, params)
    },
    /** `POST /api/rows/bindings`: binds a thread to a subject; the `bindings` service answers with this. */
    async bindSubject(subject: string, threadId: string): Promise<{ bound: boolean; row: PageRow }> {
      if (!isSubjectKey(subject)) throw new BadRequest(`subject ${JSON.stringify(subject)} is not a subject key (story:o/r#N, epic:o/r#N, pr:o/r#N or env:o/r@branch)`)
      return repoLock.run(lockKeyOf(subject), () => bindTo(subject, threadId))
    },
    /** The row a marker write names: its key, and the `rows/{id}/log` subject the entry goes under. */
    async markerRow(id: string): Promise<PageRow> {
      return pageRowOf(keyOf(id))
    },
    /** docketship#4216: the held row, as the thread verbs read it, so the file list of a PR reads no derive. A key with no row is a NotFound. */
    async heldRow(id: string): Promise<PageRow> {
      return verbGet(id)
    },
  }

  /** Answers a ready-approval card: `approve` labels every story it lists, and either answer records their numbers so the card leaves and stays away for them. */
  const answerReadyApproval = async (repo: string, approve: boolean, params: Params): Promise<PageRow> => {
    const key = keyFromParams(params)
    const hooks = deps.statusReviewCard
    const before = await pageRowOf(key)
    if (hooks?.record === undefined || (approve && hooks.approve === undefined)) throw new NotImplemented('This hub cannot write the answer to this card')
    const numbers = (readyApprovalStories(hooks.reports(), hooks.records(), await heldOrCurrent()).get(repo) ?? []).map((story) => story.number)
    if (approve) await hooks.approve?.(before.repo, numbers)
    await hooks.record({ threadId: STATUS_REVIEW_RULE, rule: READY_APPROVAL_RULE, key: repo, value: JSON.stringify(numbers), at: now().toISOString() })
    await deps.settle?.()
    const after = (await afterWrite()).find((row) => row.key === key)
    const text = approve ? `${numbers.length} stories were approved` : `${numbers.length} stories were left as they are`
    return structuredClone(after ?? { ...before, presentation: { ...before.presentation, section: 'done', actions: [], cleared: { kind: 'other', ref: key, text } } })
  }
  /** docketship#4075: runs a lesson verb on a `lesson:` row and answers the row as the next compute reads it; a row that is gone then answers as done with `gone` as the cause. */
  const lessonVerb = async (params: Params, verb: string, run: (verbs: LessonPromotions, id: string) => Promise<unknown>, gone: (id: string) => string): Promise<PageRow> => {
    const key = keyFromParams(params)
    const id = lessonIdOfRowKey(key)
    if (id === undefined) throw new BadRequest(`${verb} works on a lesson row; ${key} is not one`)
    if (deps.lessons === undefined) throw new NotImplemented('This hub has no hub store to keep lessons in')
    const before = await pageRowOf(key)
    await run(deps.lessons.verbs, id)
    const after = (await afterWrite()).find((row) => row.key === key)
    return structuredClone(after ?? { ...before, presentation: { section: 'done', label: gone(id), actions: [], cleared: { kind: 'other', ref: id, text: gone(id) } } })
  }

  /** `service.get` for the verbs: the held row, so a press reads no derive. */
  const verbGet = async (id: string): Promise<PageRow> => {
    const key = keyOf(id)
    const row = (await heldOrCurrent()).find((candidate) => candidate.key === key)
    if (row === undefined) throw await missingRow(key)
    return structuredClone(row)
  }

  /**
   * The launch verbs' admission reads (`fresh`, `freshCore`) from the held rows, so a Start press waits for no derive; the first press before any derive computes. The GitHub verbs keep `service.fresh`: a merge
   * must see a hold the rows have not caught up with (row-github-verbs.test.ts).
   */
  const freshHeld = async (id: string): Promise<PageRow> => (held === undefined ? service.fresh(id) : verbGet(id))
  const freshCoreHeld = async (id: string): Promise<Row> => {
    if (held === undefined) return service.freshCore(id)
    const key = keyOf(id)
    void heldOrCurrent()
    const row = held.core.get(key)
    if (row === undefined) throw await missingRow(key)
    return row
  }
  /** A verb's answer is the row as a recompute that holds its write reads it, when one lands within `answerWaitMs`; else the row the verb read. Fields the verb adds (`launch`) stay. */
  const refreshed = async (row: PageRow, params: Params): Promise<PageRow> => {
    const key: unknown = (row as { key?: unknown }).key
    if (typeof key !== 'string') return row
    const next = (await afterWrite()).find((candidate) => candidate.key === key)
    if (next === undefined) return row
    return { ...row, ...(params.provider === undefined ? structuredClone(next) : next) }
  }
  const finishing = (verb: (data: unknown, params: Params) => Promise<PageRow>) => async (data: unknown, params: Params): Promise<PageRow> => refreshed(await verb(data, params), params)

  // #2228: the thread verbs, one block so the verb sets of other stories merge beside it.
  // A send to an agent runs outside the repo lock (`repo-scope.ts`); every other call on the link is a read of held state.
  const link: typeof deps.verbs.link = { ...deps.verbs.link, command: (...args) => offLock(() => deps.verbs.link.command(...args)) }
  // docketship#4104: the one pulls/files read of a line comment runs on the hub's `gh` login, the same one the GitHub verbs write with.
  const commentGh = deps.githubWrites?.gh ?? deps.launch?.gh
  const threadVerbs = createRowThreadVerbs({ get: (id) => verbGet(id), threads: link, ...(deps.verbs.automation === undefined ? {} : { automation: deps.verbs.automation }), ...(deps.verbs.followUpModel === undefined ? {} : { followUpModel: deps.verbs.followUpModel }), ...(deps.verbs.newId === undefined ? {} : { newId: deps.verbs.newId }), ...(deps.viewer === undefined ? {} : { viewer: deps.viewer }), ...(deps.policy === undefined ? {} : { policy: deps.policy }), ...(commentGh === undefined ? {} : { gh: commentGh }), ...(deps.log === undefined ? {} : { log: deps.log }), now })
  // #2230: the GitHub write verbs, in their own block beside the thread verbs.
  const githubVerbs = deps.githubWrites === undefined ? unwiredGithubVerbs() : createRowGithubVerbs({
    ...deps.githubWrites,
    get: (id) => verbGet(id),
    fresh: (id) => service.fresh(id),
    ...(deps.log === undefined ? {} : { log: deps.log }),
    sources: async () => {
      const ledger = deps.ledger?.() ?? EMPTY_LEDGER
      return { github: (await readGithubSnapshot(deps.github, deps, now())).github, policy: deps.policy?.() ?? EMPTY_POLICY, launches: [...ledger.launches, ...(ledger.foreign ?? [])] }
    },
    readGh: deps.github.readGh,
    readBack: (repo, targets) => deps.github.readBack(repo, targets),
    repoFile: (repo) => deps.github.readRepoFile(repo),
    threads: link,
    ...(deps.verbs.followUpModel === undefined ? {} : { followUpModel: deps.verbs.followUpModel }),
    ...(deps.roleGate === undefined ? {} : { roleGate: deps.roleGate }),
    now,
  })
  // docketship#4103: Keep this one, in its own block: a PR body write, the PR closes and the thread settles, under the repo's lock.
  const keepAttempt = createKeepAttempt({
    fresh: (id) => service.fresh(id),
    get: (id) => verbGet(id),
    gh: commentGh,
    threads: link,
    launches: () => {
      const ledger = deps.ledger?.() ?? EMPTY_LEDGER
      return [...ledger.launches, ...(ledger.foreign ?? [])]
    },
    writes: deps.writes,
    automation: deps.verbs.automation,
    readBack: (repo, targets) => deps.github.readBack(repo, targets),
    roleGate: deps.roleGate,
    newId: deps.verbs.newId ?? randomUUID,
    now,
    log: deps.log,
  })
  // #2232: restore and retire, in their own block.
  const worktreeVerbs = createRowWorktreeVerbs({ get: (id) => verbGet(id), threads: link, reportedLaunches: deps.verbs.reportedLaunches ?? (() => new Set()), launches: (subject) => launchesOf(deps.ledger?.() ?? EMPTY_LEDGER, subject as SubjectKey), ...(deps.writes === undefined ? {} : { writes: deps.writes }), ...(deps.settle === undefined ? {} : { settle: deps.settle }), now })
  // docketship#2231: the launch verbs, in their own block. `approve` is the GitHub block's on a label step and this block's on a launch step.
  const launch = deps.launch
  const launchOn = deps.threads.launchOn
  const machineOf = deps.threads.machineOfEnvironment
  const launchBlock =
    launch === undefined || launchOn === undefined || machineOf === undefined
      ? undefined
      : createRowLaunchVerbs({
          // docketship#2292: a launch reads its repo again, as the bridge's `storyChanged` drops the repo's graph.
          options: { ...launch.options, storyChanged: launch.options.storyChanged ?? ((repo) => void deps.github.refreshRepo(repo).catch((error: unknown) => deps.log?.(`story refresh of ${repo} failed: ${error instanceof Error ? error.message : String(error)}`))) },
          sentModels: launch.sentModels,
          lessons: launch.lessons,
          get: (id) => verbGet(id),
          repoNamed: (repo) => deps.github.repos().find((name) => name.toLowerCase() === repo.toLowerCase()),
          fresh: (id) => freshHeld(id),
          freshCore: (id) => freshCoreHeld(id),
          running: {
            runningThreads: async () => (await heldOrCurrentState()).running,
            rowOf: async (key) => (await heldOrCurrentState()).byKey.get(key),
          },
          sources: async () => ({ github: (await readGithubSnapshot(deps.github, deps, now())).github, policy: deps.policy?.() ?? EMPTY_POLICY }),
          ledger: () => deps.ledger?.() ?? EMPTY_LEDGER,
          link: {
            launchOn: (machineId, payload, onProgress, requestId, onLate) => offLock(() => launchOn(machineId, payload, onProgress, requestId, onLate)),
            ...(deps.threads.connected === undefined ? {} : { connected: deps.threads.connected }),
            machineOfEnvironment: (environmentId) => machineOf(environmentId),
            ...(deps.threads.t3EnvironmentIds === undefined ? {} : { t3EnvironmentIds: deps.threads.t3EnvironmentIds }),
            ...(deps.threads.cliPathOf === undefined ? {} : { cliPathOf: deps.threads.cliPathOf }),
            // docketship#2292: a live thread on the branch a press would launch answers it (PICKER-41); a thread is listed once an agent holds it.
            liveThreadOnBranch: async (machineId, branch, only) => (await deps.threads.list()).find((t) => t.machineId === machineId && t.branch === branch && t.settledAt === null && t.archivedAt === null && t.deletedAt === null && t.relationshipToParent !== 'subagent' && (only?.running !== true || isLiveRun(activeRun(threadFactsOf(t))?.status ?? '')))?.threadId,
            listed: async (threadId) => (await deps.threads.get(threadId)) !== undefined, command: (threadId, verb, text, modelSelection) => link.command(threadId, verb, text, modelSelection) },
          writes: deps.writes,
          settle: deps.settle,
          gh: launch.gh,
          history: (option) => launchHistory(deps.threads, deps.ledger?.() ?? EMPTY_LEDGER, option),
          roleGate: deps.roleGate,
          newId: deps.verbs.newId ?? randomUUID,
          now,
          log: deps.log,
        })
  const unwiredLaunch = async (): Promise<PageRow> => { throw new Unavailable('This hub has no launch settings configured') }
  const rowLaunchVerbs = launchBlock === undefined ? undefined : (({ fixError: _fixError, askWhy: _askWhy, promoteThread: _promoteThread, auditThread: _auditThread, ...verbs }) => verbs)(launchBlock)
  const launchVerbs: Record<string, (data: unknown, params: Params) => Promise<PageRow>> = rowLaunchVerbs ?? Object.fromEntries([...ROW_LAUNCH_VERBS, 'approve'].map((verb) => [verb, unwiredLaunch]))
  const approve = async (data: unknown, params: Params): Promise<PageRow> => {
    const id = params !== undefined && 'recordId' in params && typeof params.recordId === 'string' ? params.recordId : ''
    if (id === '') throw new BadRequest('This method needs a row id: POST /api/rows/{id}:<verb>')
    const approvalRepo = repoOfReadyApprovalKey(keyOf(id))
    if (approvalRepo !== undefined) return answerReadyApproval(approvalRepo, true, params)
    const row = await service.fresh(id)
    const sources = await readGithubSnapshot(deps.github, deps, now())
    const labelStep = isLabelApproval(row, sources.github, deps.policy?.() ?? EMPTY_POLICY)
    return labelStep || launch === undefined ? githubVerbs.approve!(data, params) : launchVerbs.approve!(data, params)
  }
  // Every write verb of a row runs under the repo's lock through its admission and its shared-state reads and writes, so a bind, a close and a start on one repo do not interleave. The lock is
  // given back at the first send to an agent (`link.command`, `launchOn`), so the lock covers admission only.
  const underRepoLock = (verb: (data: unknown, params: Params) => Promise<PageRow>) => (data: unknown, params: Params): Promise<PageRow> => {
    const id = params !== undefined && 'recordId' in params && typeof params.recordId === 'string' ? params.recordId : ''
    return holdRepoLock(repoLock, lockKeyOf(id), () => verb(data, params))
  }
  // docketship#4415: a Run box sends its output through the row's text action. A delivered press for an after-merge step marks the story, which the post-merge run reads before it counts a failed `post-deploy` item.
  const markingRunOutput = (verb: (data: unknown, params: Params) => Promise<PageRow>) => async (data: unknown, params: Params): Promise<PageRow> => {
    const text: unknown = typeof data === 'object' && data !== null && 'text' in data ? data.text : undefined
    const id = params !== undefined && 'recordId' in params && typeof params.recordId === 'string' ? params.recordId : ''
    // Every Run box message opens with `Ran `, so any other press reads no row here.
    if (commentGh === undefined || typeof text !== 'string' || !text.startsWith('Ran `') || id === '') return verb(data, params)
    const row = await verbGet(id)
    const step = row.presentation.decision?.run?.step
    const answer = await verb(data, params)
    if (row.kind !== 'pr' && row.number > 0 && step !== undefined && isAfterMergeOutput(step, text)) {
      // The thread already has the output, so a failed comment is logged and the press still answers.
      await commentGh.run(['issue', 'comment', String(row.number), '--repo', row.repo, '--body', RUN_OUTPUT_COMMENT], { repo: row.repo })
        .catch((error: unknown) => deps.log?.(`run output of ${row.key}: the story was not marked: ${error instanceof Error ? error.message : String(error)}`))
    }
    return answer
  }
  const markingTextVerbs = (verbs: Record<string, (data: unknown, params: Params) => Promise<PageRow>>, only: readonly string[]): Record<string, (data: unknown, params: Params) => Promise<PageRow>> =>
    Object.fromEntries(only.map((name) => [name, markingRunOutput(verbs[name]!)]))
  // docketship#2292: each verb leaves one `action` attempt in the row's log.
  const logged = (name: string, verb: (data: unknown, params: Params) => Promise<PageRow>) => withActionLog({ writes: deps.writes, get: (id) => verbGet(id), ...(deps.verbs.newId === undefined ? {} : { newId: deps.verbs.newId }), log: deps.log, journal: deps.journal }, name, verb)
  // docketship#4213: not a verb and no HTTP method; the hub's budget park calls it in this process.
  const abandonAttemptsOnBudgetStop = createAbandonAttemptsOnBudgetStop({
    fresh: (id) => service.fresh(id),
    launches: () => {
      const ledger = deps.ledger?.() ?? EMPTY_LEDGER
      return [...ledger.launches, ...(ledger.foreign ?? [])]
    },
    writes: deps.writes,
    now,
    log: deps.log,
  })
  // docketship#2475: a repeat of a completed press with the same requestId gets the first answer and no second log entry, as the bridge's route cache did. This holds for the launch verbs and `approve` too (docketship#2543): they answer a repeat from their own memory, and without this wrapper the log wrote one attempt per press.
  const answeredRequests = new Map<string, Promise<PageRow | null>>()
  const lockAll = (verbs: Record<string, unknown>, only?: readonly string[]): Record<string, unknown> =>
    Object.fromEntries(Object.entries(verbs).map(([name, verb]) => {
      if (typeof verb !== 'function' || (only !== undefined && !only.includes(name))) return [name, verb]
      const wrapped = logged(name, finishing(underRepoLock(verb as (data: unknown, params: Params) => Promise<PageRow>)))
      return [name, withAnsweredRequests(answeredRequests, wrapped)]
    }))
  return {
    ...service,
    ...lockAll(service as unknown as Record<string, unknown>, ROW_LEDGER_VERBS),
    ...lockAll({ ...threadVerbs, ...markingTextVerbs(threadVerbs, ['reply']) }),
    ...lockAll(githubVerbs),
    ...lockAll({ 'keep-attempt': keepAttempt }),
    ...lockAll(worktreeVerbs),
    abandonAttemptsOnBudgetStop,
    ...lockAll({ ...Object.fromEntries(ROW_LAUNCH_VERBS.map((verb) => [verb, launchVerbs[verb]])), ...markingTextVerbs(launchVerbs, ['answer-with-text', 'thread-on-this']) }),
    // docketship#2288: the launch runner's cleanup launch, called in this process; `app.ts` lists no HTTP method for it.
    cleanup: underRepoLock(launchVerbs.cleanup ?? (async (): Promise<PageRow> => { throw new Unavailable('This hub has no launch settings configured') })),
    approve: withAnsweredRequests(answeredRequests, logged('approve', finishing(underRepoLock(approve)))),
    /** docketship#2362: an error toast's Fix, a launch with no row, run under the docketship repo's lock as the bridge's route held it. */
    fixError: (data: unknown): Promise<LaunchAnswer> => {
      if (launchBlock === undefined) throw new Unavailable('This hub has no launch settings configured')
      return holdRepoLock(repoLock, ownRepo().toLowerCase(), () => launchBlock.fixError(data))
    },
    /** docketship#4855: the launch runner's promote thread of a lesson, a launch with no row, run under the lesson's repo lock; `app.ts` lists no HTTP method for it. */
    promoteThread: (plan: PromoteThreadPlan): Promise<LaunchAnswer> => {
      if (launchBlock === undefined) throw new Unavailable('This hub has no launch settings configured')
      return holdRepoLock(repoLock, plan.repo.toLowerCase(), () => launchBlock.promoteThread(plan))
    },
    /** docketship#409: the drift pass's audit thread for a repo, a launch with no row, run under that repo's lock; `app.ts` lists no HTTP method for it. */
    auditThread: (plan: AuditLaunchPlan): Promise<{ threadId: string }> => {
      if (launchBlock === undefined) throw new Unavailable('This hub has no launch settings configured')
      return holdRepoLock(repoLock, plan.repo.toLowerCase(), () => launchBlock.auditThread(plan))
    },
    /** docketship#2984: a pace chip's Ask-why, a launch with no row, run under the docketship repo's lock like an error toast's Fix. */
    askWhy: (data: unknown): Promise<{ threadId: string; threadUrl: string | null }> => {
      if (launchBlock === undefined) throw new Unavailable('This hub has no launch settings configured')
      return holdRepoLock(repoLock, ownRepo().toLowerCase(), () => launchBlock.askWhy(data))
    },
  } as unknown as typeof service & typeof threadVerbs & typeof githubVerbs & typeof worktreeVerbs & { approve: typeof approve; fixError(data: unknown): Promise<LaunchAnswer>; abandonAttemptsOnBudgetStop(story: string): Promise<void>; askWhy(data: unknown): Promise<{ threadId: string; threadUrl: string | null }> }
}
