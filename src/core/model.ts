// Row lifecycle (reqts/row-lifecycle.md §7): the types every module in src/core shares. Nothing here does I/O
// or reads a clock; `now` is always an argument.
import { z } from 'zod';
import type { ApprovalGate } from './approvals.js';
import { AskSchema } from './ask.js';
import type { Brief, BriefParts } from './brief.js';
import type { RunCard, RunRead } from './run-step.js';
import { DEFAULT_FIX_SKIP_CHECKS } from './process-checks.js';
import { DEFAULT_REVIEW_STANDARD, type ReviewBlock, type ReviewStandard } from './review-standard.js';
import type { VerifyFailure, VerifyPolicy } from './verify-gate.js';

/** `story:owner/repo#N`, `epic:owner/repo#N`, `pr:owner/repo#N`, `env:owner/repo@branch`, or `branch:owner/repo@branch` (the keys `producer/work-graph/schema.ts` already uses). */
export type SubjectKey = string;
export type SubjectKind = 'story' | 'epic' | 'pr' | 'env' | 'branch' | 'lesson';

/** `owner/repo#N`, lowercase. */
export type IssueRefKey = string;

export interface IssueRef {
  /** `owner/repo#N`. */
  ref: IssueRefKey;
  state: 'open' | 'closed' | 'unknown' | 'unread'; // `unread`: no state held yet, blocks a start until the lookup lands (#4487); `unknown`: looked up, not found
  /** docketship#5050: set on an epic's sub-issue closed as not planned, which no done count includes. */
  notPlanned?: true;
}

export interface PrRef {
  repo: string;
  number: number;
  url: string;
}

/** One `owner:`-tagged Done-when item: its text (the words after the tag, trimmed), and the repo path or URL it cites, `null` when it cites neither. */
export interface ReviewItem {
  text: string;
  referencePath: string | null;
}

export interface DataFinding {
  code: 'cycle' | 'dropped-blocker' | 'no-epic' | 'blocker-overflow' | 'unknown-journey';
  text: string;
}

type MarkerStatus = 'needs-input' | 'ready' | 'blocked' | 'deferred' | 'active' | 'done' | 'dropped';

export interface Marker {
  status: MarkerStatus;
  /** The as-written status, so a `needs-review` marker stays distinguishable from `needs-input`. */
  rawStatus: string;
  reason: string | null;
  /** `YYYY-MM-DD`, set only on `deferred`. */
  until: string | null;
  confirmedAt: string | null;
  /** Explicit `owner/repo#N` blockers a `blocked` marker lists; absent when it lists none (its reason is read instead). */
  refs?: string[]; /** docketship#5384: the T3 thread that wrote an `active` marker; absent when it names none. */ thread?: string;
}

/** docketship#1941: the `epicChildren.problems` entry for an epic body with no `## Stories` heading. An epic verify does not wait on it; every other problem still holds one. */
export const NO_STORIES_HEADING = 'no ## Stories heading'

/** docketship#3289: text written by a login outside the repo's trusted set. */
export interface OutsideText {
  login: string | null;
  association: string | null;
  kind: 'body' | 'comment';
  text: string;
}

/** One issue as `github-source` reads it. Every list is already parsed out of the body and comments; core reads no markdown. */
export interface IssueFacts {
  key: SubjectKey;
  repo: string;
  number: number;
  kind: 'story' | 'epic';
  title: string;
  url: string;
  state: 'open' | 'closed';
  stateReason: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  labels: string[];
  marker: Marker | null;
  /** GitHub `blocked_by` dependency edges, deduplicated. */
  blockedBy: IssueRef[];
  /** docketship#4829: the open blockers GitHub counts and `blockedBy` leaves out (a repo the App cannot read). They have no ref. Absent: none. */
  unlistedBlockers?: number;
  /** Issues a `blocked` marker lists in its `refs`; empty for a marker with none (docketship#686). */
  markerRefs: IssueRef[];
  hasDoneWhen: boolean;
  lint: string[];
  /** `## Parked` bullets and the newest `**Parked:**` comment. Empty: not parked. */
  parked: string[]; /** docketship#4512: the unanswered post-merge bullets of a closed story's `## Parked` (a closed issue's `parked` stays empty). Absent: none. */ closedAsks?: string[];
  /** docketship#2744: the top-level entries of the body's `## Answered` section, each with its nested answer as one line of text. Absent: the body has no such section or no entry. A brief whose questions all sit here is answered. */
  answered?: string[];
  /** docketship#308: the body's `## Parked` section holds at least one bullet with an `Answer` child and no unanswered bullet, and no unanswered `**Parked:**` comment stands. Absent: some question is open or the section answers nothing. */
  parkedAnswered?: true;
  /** #952: a comment opening with `**Repro:**` exists on the issue, so a defect's repro thread has posted its failing test. Absent: no such comment. */
  reproPosted?: boolean;
  /** Open questions (`## Questions for James`, `needs:`). */
  questions: string[];
  /** docketship#3189: the newest `<!-- docketship:brief -->` comment on the issue; absent or null when it has none. */
  brief?: Brief | null;
  /** docketship#3257: the newest valid `<!-- docketship:run -->` comment, with the state of the PR it waits on; absent or null when it has none. */
  run?: RunRead | null;
  /** #1075: the typed `docketship_report` a thread left on the issue, when one is present. `null`/absent: no report. */
  report?: Report | null;
  /** Unaccepted `owner:` Done-when items; set only once a PR has merged and the issue stayed open. */
  reviewItems: ReviewItem[];
  /** docketship#1873: unaccepted `owner:` Done-when items on an open issue, merged PR or not. Absent: not read. */
  openOwnerItems?: number;
  /** The texts of those unaccepted `owner:` items, as `accept-item` expects them. Absent: not read, or none are open. */
  openOwnerItemTexts?: string[]; /** docketship#3838: the items of the body's `## Owner inputs` section, each marked answered or not. Absent: not read, or the body has no such section. */ ownerInputs?: OwnerInput[]; /** The story's outcome sentence and Done-when lines, read from its body; absent on an epic, a closed issue, or a body with neither. */ askFacts?: StoryAsk;
  /** docketship#4768: the newest edit of the issue body (GitHub's `lastEditedAt` and `editor`), shaped as `PrSnapshot.bodyEdit`; absent when the body was never edited or the read carried none. */
  bodyEdit?: PrSnapshot['bodyEdit'];
  /** docketship#4768: `doneCheckDigest` of an open issue's body. Absent: the issue is closed, or the source computed none. */
  doneCheckDigest?: string;
  /** docketship#167: the repo paths the `test:` and `cmd:` Done-when items of an open issue's body cite (`doneWhenPaths`), so a merge finds the stories it may have met without reading bodies. Absent: the issue is closed, or the source computed none. */
  doneWhenPaths?: string[];
  /** Sub-issues of this issue. */
  children: IssueRef[];
  /** Validation of the epic's story list against GitHub's sub-issue connection. Absent when not read. */
  epicChildren?: { problems: string[] };
  /** The parent epic's key, or null. */
  epic: SubjectKey | null;
  dataFindings: DataFinding[];
  /** Open PRs that close this issue. */
  closingPrs: PrRef[]; /** docketship#4798: the numbers of the PRs in the issue's own closing list that GitHub reports merged. Absent: none. */ mergedPrs?: number[]; /** docketship#26: the numbers of the PRs in the issue's own closing list that GitHub reports closed without a merge. Absent: none. */ closedPrs?: number[];
  /** TEAM-2 (#43): GitHub logins assigned to the issue; absent when the source carried none. */
  assignees?: string[];
  /** docketship#3025: who filed the issue; `isBot` is true for any account GitHub does not type `User`. Absent when the source carried none. `association` (docketship#3289) is GitHub's `authorAssociation`; absent when the read carried none. */
  author?: { login: string | null; isBot: boolean; association?: string | null };
  /** docketship#3289: who added the newest `approved` label (its newest `LabeledEvent`). Absent or null: the read carried no such event. */
  approvedBy?: { login: string | null; isBot: boolean } | null;
  /** docketship#3490: who added the newest `on-hold` label and when (its newest `LabeledEvent`); null when the read saw label events and none was `on-hold`. Absent: the read carried no such event. */
  heldBy?: { login: string | null; at: string } | null;
  /** docketship#3494: the author and time of the status comment that wrote `marker` (its last edit, else its creation); absent when the marker is not from a comment the read stamped. */
  markerBy?: { login: string | null; at: string };
  /** docketship#3289: the issue body and comments written by a login whose GitHub association is not OWNER, MEMBER or COLLABORATOR; the brief quotes each one the policy does not trust inside a fenced block. Absent: none. */
  outsideText?: OutsideText[];
  /** The newest issue comments, when their authors have been read. Deleted authors have no login. */
  recentComments?: Array<{ login: string | null; createdAt: string; isBot: boolean }>;
}

/** TEAM-3 (#44): a thread's owner and id, as published in the shared state store. */
export interface ThreadRecord {
  login: string;
  threadId: string;
}

export type Checks = 'success' | 'failure' | 'pending' | 'none';
/** GitHub's `mergeable` field on a pull request. */
const MERGEABLE_VALUES = ['MERGEABLE', 'CONFLICTING', 'UNKNOWN'] as const;
export type Mergeable = (typeof MERGEABLE_VALUES)[number];

/** A fresh, complete read of a PR's named checks and GitHub's policy for that PR. */
export interface RequiredCheckPr {
  number: number;
  headSha: string;
  checks: Array<{ name: string; state: 'success' | 'failure' | 'pending'; required: boolean }>;
}

/** A ready marker written when a wake exhausted its delivery attempts. */
export const UNDELIVERED_WAKE_REASON = 'wake undelivered';

export interface PrSnapshot {
  key: SubjectKey;
  repo: string;
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  checks: Checks;
  mergeable: Mergeable;
  reviewDecision: ReviewDecision | null;
  headRef: string;
  baseRef: string;
  headSha: string | null;
  labels: string[];
  createdAt: string;
  body: string;
  files: string[];
  filesTruncated: boolean;
  /** Keys of the issues this PR closes. */
  closes: SubjectKey[];
  /** The full head sha in the token owner's `<!-- docketship:reviewed <sha> -->` comment, or null. */
  reviewedSha: string | null;
  /** docketship#3189: per-file line counts of the changed files read (every page, #4334); absent when the read carried none. */
  fileStats?: Array<{ path: string; additions: number; deletions: number }>;
  /** docketship#54: the commit headlines of a promotion PR (develop into the promotion branch), oldest first; absent on any other PR. Squash merges make each headline the title of a PR merged into develop. */
  releasePrs?: string[];
  /** docketship#3189: the newest `<!-- docketship:brief -->` comment on the PR; absent or null when it has none. */
  brief?: Brief | null;
  /** docketship#3257: the newest valid `<!-- docketship:run -->` comment, with the state of the PR it waits on; absent or null when it has none. */
  run?: RunRead | null;
  /** docketship#2349: the findings block the PR's review thread recorded, or null/absent when none was. Read against the repo's `reviewStandard` when `afterPr` is `ai-review`. */
  review?: ReviewBlock | null;
  /** docketship#426: the head commit's `committedDate`; absent when the read carried none. */
  lastPushAt?: string;
  /** TEAM-2 (#43): the PR author's login, or null when GitHub reports none (a deleted account). */
  author?: string | null;
  /** TEAM-2 (#43): true when the author is a GitHub App or other bot. */
  authorIsBot?: boolean;
  /** TEAM-2 (#43): logins asked to review; a requested team is not listed. */
  requestedReviewers?: string[];
  /** reqts/reviewer-nudge-72h.md: when the wait on `requestedReviewers` began: the newest review request still outstanding, else the newest ready-for-review event. Absent when the read carried neither. */
  reviewRequestedAt?: string;
  /** #1074: the failing checks with their failure signature (the conclusion or state); absent when the source did not read them. */
  failingChecks?: Array<{ name: string; signature: string }>;
  /** docketship#4081: every context of the head rollup (the newest run per name), read when the whole rollup was read. A CheckRun carries `conclusion` (null while it runs), a StatusContext carries `state`. `readyChecks` reads it against the repo's `checks.ready`. Absent: the contexts were not read. */
  checkContexts?: Array<{ name: string; conclusion: string | null; state: string | null }>;
  /** docketship#3877: the newest edit of the PR body (GitHub's `lastEditedAt` and `editor`); absent when the body was never edited or the read carried none. A null editor is a deleted account. */
  bodyEdit?: { at: string; editor: { login: string; isBot: boolean } | null };
  /** docketship#3488: the first output line of the newest `docketship done-check` comment's first unmet item; absent when the PR has no such comment or the read carried no comments. */
  doneWhenLine?: string;
  /** docketship#4328: the newest done-check comment, written at this head sha, counts 0 failed and 1 or more unrunnable items. `scanFixes` starts no Fix on it when `docketship/done-when` is the only failing check. */
  doneWhenUnrunnable?: true;
  /** The rollup reads `failure` while a check on the head is still running. A wake waits until it clears. */
  checksRunning?: true;
  /** docketship#1459: the rollup is pending on commit statuses alone (no check run, no unfinished page): the names of the pending statuses and the newest `createdAt` among them. `prFacts` reads one older than `STALE_PENDING_STATUS_MS` as red. */
  pendingStatus?: { name: string; since: string; description?: string };
  /** docketship#3477: the newest `createdAt` (a commit status) or `completedAt` (a check run) among the head rollup's contexts read. `spentMergeRecord` ignores a `has checks failing` record older than it. Absent when no context carries a time. */
  checksAt?: string;
  /** reqts/merge-queue-enqueue.md: GitHub's `isInMergeQueue`; set only when true. `prFacts` reads such a PR as `mergeable` with `queued`. */
  inMergeQueue?: true;
}

export interface EnvSnapshot {
  key: SubjectKey;
  repo: string;
  branch: string;
  sha: string;
  checks: Checks;
}

/** docketship#425: a branch pushed to the repo with commits the default branch lacks, that no PR names. `author` is the last commit's login (`null`: no account), `ahead` the commits the default branch lacks. */
export interface BranchSnapshot {
  key: SubjectKey;
  repo: string;
  branch: string;
  sha: string;
  author: string | null;
  lastCommitAt: string;
  ahead: number;
  /** The branch's page on GitHub. */
  url: string;
}

export interface GithubSnapshot {
  issues: IssueFacts[];
  prs: PrSnapshot[];
  envs: EnvSnapshot[];
  /** docketship#425: absent in a snapshot built before pushed branches were read. */
  branches?: BranchSnapshot[];
  problem: SourceProblem | null;
}

/** The ten values of a T3 run's `status`, in the order T3 writes them. The type and the zod enum derive from this tuple. */
export const RUN_STATUSES = ['preparing', 'queued', 'starting', 'running', 'waiting', 'completed', 'interrupted', 'failed', 'cancelled', 'rolled_back'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** The five run statuses that count as a live run: T3 is still working or waiting on the thread. */
export const LIVE_RUN_STATUSES = ['preparing', 'queued', 'starting', 'running', 'waiting'] as const satisfies readonly RunStatus[];
const LIVE_RUN_SET: ReadonlySet<string> = new Set(LIVE_RUN_STATUSES);

/** True when `status` is one of `LIVE_RUN_STATUSES`; any other string (a status T3 added later) reads as not live. */
export function isLiveRun(status: string): boolean {
  return LIVE_RUN_SET.has(status);
}

/** The five run statuses that count as a settled run: T3 has stopped. Every status in `RUN_STATUSES` is either live or settled. */
export const SETTLED_RUN_STATUSES = ['completed', 'interrupted', 'failed', 'cancelled', 'rolled_back'] as const satisfies readonly RunStatus[];
const SETTLED_RUN_SET: ReadonlySet<string> = new Set(SETTLED_RUN_STATUSES);

/** True when `status` is one of `SETTLED_RUN_STATUSES`; any other string (a status T3 added later) reads as not settled. */
export function isSettledRun(status: string): boolean {
  return SETTLED_RUN_SET.has(status);
}

/** True when a run ended on its own: settled, minus `rolled_back`. `producer/common/t3db.ts` and `t3/thread-index.ts` read a `rolled_back` run as still running; #1484 keeps that difference from `isSettledRun`. */
export function isFinishedRun(status: string): boolean {
  return isSettledRun(status) && status !== 'rolled_back';
}

/** The four subagent statuses that count as finished (#481). A subagent in any other status is open. */
export const SUBAGENT_DONE_STATUSES = ['completed', 'failed', 'cancelled', 'interrupted'] as const;
const SUBAGENT_DONE_SET: ReadonlySet<string> = new Set(SUBAGENT_DONE_STATUSES);

/** True when `status` is one of `SUBAGENT_DONE_STATUSES`. */
export function isSubagentDone(status: string): boolean {
  return SUBAGENT_DONE_SET.has(status);
}

/** INBOX-6 (#25): the three values GitHub reports as a PR's review decision; `null` when the repo requires no review. */
export const REVIEW_DECISIONS = ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

export interface CancelledUserInput {
  text: string;
  askedAt: string;
  cancelledAt: string;
}

/** A tool call a thread has started and not finished. */
export interface OpenTool {
  name: string;
  since: string;
}

export interface T3Snapshot {
  threads: ThreadFacts[];
  problem: SourceProblem | null;
  /** #896: the remote environments whose read failed; their threads in `threads` are the last good read. Absent or empty when every remote answered. */
  environments?: Array<{ id: string; label: string; problem: SourceProblem }>;
}

/** reqts/row-lifecycle.md §5.2: the button that started a launch picks its brief template; `adopted` marks a thread docketship found already running. */
const LAUNCH_KINDS = ['start', 'answer', 'review', 'define', 'repro', 'approve', 'verify', 'unblock', 'fix', 'thread', 'discuss', 'cleanup', 'promote', 'adopted'] as const;
export type LaunchKind = (typeof LAUNCH_KINDS)[number];

/** The step of an unfinished launch (reqts/row-lifecycle.md §5.2): `worktree` is step 4, `thread` is step 5 (`launchThread`). */
export type LaunchStep = 'worktree' | 'thread';
/** Why a launch attempt failed definitely. An unknown outcome records no code; the phase derives `not-listed` from the clock. #1045: `config-blocked` is a rejection that names a disabled provider instance. #1931: `internal` is a JavaScript exception in a launch step; its error text names the step and holds the stack. */
const LAUNCH_FAILURE_CODES = ['worktree', 'no-project', 't3-unreachable', 't3-rejected', 'not-listed', 'config-blocked', 'internal'] as const;
export type LaunchFailureCode = (typeof LAUNCH_FAILURE_CODES)[number];

export const RULE_NAMES = [
  'settle-on-done',
  'settle-superseded',
  'settle-closed',
  'settle-blocked',
  'settle-untyped',
  'settle-stalled',
  'settle-guard',
  'guard-ask',
  'settle-hand',
  'settle-undelivered',
  'settle-cancelled',
  'settle-row',
  'archive-quiet',
  'close-claimed',
  'close-epic',
  'close-superseded',
  'reviewer-nudge',
  'approval-nudge', // reqts/approvals-policy.md ("Nudge"): one comment per approvals gate and window, keyed `<gate>@<head sha | story>`
  'stop-request',
  'budget-stop',
  'stop-wakes',
  'goal',
  'wake',
  'wake-observation',
  'wake-parked',
  'nudge',
  'auto-merge', 'merge-queued', 'merge-landed', // reqts/queue-merge-landing.md
  'merge-pause', 'merge-resume', // docketship#4082: the owner's pause switch on a repo's merge lane (reqts/merge-pause.md)
  'merge-updated', // docketship#5280: the lane's accepted `update-branch`, keyed by the offered head (reqts/merge-press-behind-base.md, "Merge lane")
  'retry',
  'config-retry', 'internal-retry', // reqts/internal-error-retry.md
  'review-relaunch', // docketship#4984: the one relaunch of a Review launch T3 never listed
  'outage-retry', 'recurring', // docketship#4067; docketship#4090: one record per due instant of a repo file's `recurring:` entry
  'status-review', // docketship#303: one record per due day of the daily status review; the key is the due instant, the value JSON `report` or `skipped`
  'status-review-dismissed', // docketship#318: a Dismiss of the morning card an earlier build showed; kept so its stored records still read
  'ready-approval-answered', // the owner answered a ready-approval card; the key is the repo and the value the issue numbers it listed
  'verify-armed', // docketship#4824: a repo's policy gained or dropped `verify`
  'restore',
  'fix',
  'fix-exhausted',
  'fix-deferred',
  'fix-relaunch',
  'fix-rerun',
  'fix-noop-base',
  'fix-base-retry', 'fix-escalated', 'develop-red', 'develop-green', 'stale-red-update', // docketship#3844: the hub's develop sightings and its update of a PR whose red check predates a fixed develop
  'ai-review',
  'moscow-review', 'moscow-status', // docketship#4303: one MoSCoW review thread per head sha of a red PR that fails moscow-review; docketship#5182: `moscow-status` says the hub wrote that head's success status (key: the sha, value `success` or `failed`)
  'ai-fix',
  'done-check', 'done-check-finished', // docketship#4702: `done-check-finished` says a run reported back (src/core/done-check-gate.ts)
  'post-merge',
  /** docketship#4678: the hub started the fix thread of a merge sha whose post-merge check failed (record key: the sha, value `launched`). */
  'post-merge-fix',
  'post-merge-intent',
  /** docketship#167: one story's dry run for one merge (`looksDoneKey`): `null` at the start, then `card` (the story got its question), `none` (an item failed or none could run) or `failed` (the run did not report). `looks-done-pass` (key: the merge sha) says the pass has read that merge's intent. */
  'looks-done', 'looks-done-pass',
  'quota-lane',
  'quota-instance',
  'lane-ok',
  'quota-relaunch',
  'epic-verify',
  'brief-rewrite',
  'parked-answer', 'adopt-orphan',
  'recommendation-write', 'brief-defect', 'batch', 'batch-candidate', // 'batch': reqts/merge-batch.md, one record per batch transition (src/core/batch-state.ts); 'batch-candidate' (docketship#5151): the candidate sha a blamed PR's red batch check ran on; on this line so docs' `model.ts:<line>` cites keep their lines
  'shared-check-intent',
  'shared-check-issue',
  'shared-check-wait',
  'verify-gate', 'verify-feedback', // docketship#4089: a repo's verify command before the hub settles a done claim
  'status-rerun', 'fix-closed', 'story-reopened', // docketship#4856: reqts/stuck-automation.md
] as const

/** docketship#1930: an automatic repair's rule is `heal:<invariant>`, one per invariant the repair restores, so the list above cannot name them. */
export type HealRule = `heal:${string}`
const HealRuleSchema = z.custom<HealRule>((value) => typeof value === 'string' && /^heal:.+$/.test(value))

/** #896: the due action behind a `pending` record; `event` is a wake's reason, which a later derive cannot recompute. */
export interface AutomationPayload {
  action: AutomationAction;
  event?: string;
  /** docketship#1071: the claim the send took in the shared store; a retry sends only while this claim is still the bridge's. */
  claim?: { key: string; epoch: number };
}

/** docketship#316: who started a thread. The `launch` set keeps one record per subject, so a later launch replaces it; this one is kept per thread. */
export type ThreadLaunch = Pick<LaunchRecord, 'threadId' | 'subjectKey' | 'kind' | 'createdAt' | 'autostart'>;

export interface LedgerSnapshot {
  launches: LaunchRecord[];
  /** thread id -> subject key, from `adopt()` (and, in the shadow run, the `thread_subject` table). */
  adopted: Record<string, SubjectKey>;
  snoozes: SnoozeRecord[];
  automation: AutomationRecord[];
  /** docketship#1043: the launches other bridges recorded, from the shared store. The derive counts them toward a subject's newest launch; the runtime never acts on them. */
  foreign?: LaunchRecord[];
  /** docketship#316: one launch record per thread, for the rules that ask who started a thread. Launch counts and a subject's newest launch never read it. */
  threadLaunches?: ThreadLaunch[];
}

export interface RepoPolicy {
  stallLimitMs: number;
  staleAfterMs: number;
  epicStaleAfterMs: number;
  autoMerge: boolean;
  risk: string;
  /** docketship#4092: what the repo declares before the workspace ceiling. Set only when the ceiling changed `autoMerge` or `risk`. */
  declared?: { autoMerge: boolean; risk: string };
  /** `labels`: a PR closing a story that carries one of these waits for the owner (docketship#730). */
  mergeHold: { hold: string[]; holdPaths: string[]; labels: string[] };
  storyDefault: 'active' | 'proposed';
  /** An `auto` PR turns `mergeable` this long after it opened (6 h today). */
  autoMergeWindowMs: number;
  /** docketship#724: the bridge starts eligible stories until this repo runs `max` threads; every label in `labels` must sit on the issue. Null: off. */
  autostart: { max: number; labels: string[]; /** docketship#3833: new story starts wait while the repo has more open story PRs than this. Absent: no limit. */ prBacklogMax?: number } | null;
  /** policy holds: a story with a matching label needs approval even under `storyDefault: 'active'`. An entry ending in `/*` matches a prefix; others match exactly. */
  approvalLabels: string[];
  /** policy holds: a story with any of `labels` and without `unless` is held until an outside reviewer acts. */
  holds: Array<{ labels: string[]; unless: string | null; waitingOn: string }>;
  /** docketship#2700: the kinds of question the answer pass never answers. Absent: `OWNER_ONLY_DEFAULT` (src/core/answer-pass.ts). `answerRuleVersion` (reqts/owner-only-rule-version.md): `ownerOnlyVersion` of those rules, set by the hub's policy source; absent reads ''. */
  answerOwnerOnly?: string[]; answerRuleVersion?: string;
  /** docketship#3289: logins trusted beside the repo owner and the GitHub associations OWNER, MEMBER and COLLABORATOR. A story filed by anyone else is held until a trusted login adds `approved`. */
  trustedAuthors: string[];
  /** docketship#2349: what the loop waits for once a PR is open. `checks` waits for CI, `ai-review` also waits for a review thread's findings to be resolved, `none` does not wait for CI. */
  afterPr: AfterPr;
  /** docketship#2349: the review procedure and the finding levels that must be resolved before an `ai-review` PR counts as reviewed. */
  reviewStandard: ReviewStandard;
  /** docketship#2349: the branch a promotion PR (`develop` or a Pipecraft promote branch) merges into, held for the owner. Null: the repo has none, and no PR reads as a promotion. */
  promotionBranch: string | null;
  /** reqts/fix-skips-process-checks.md: the failing checks a Fix thread cannot clear. A red head whose failing checks are all listed gets no Fix. */
  fixSkipChecks: string[];
  /** reqts/reviewer-nudge-72h.md: the kill switch of the 72-hour reviewer comment. Absent reads `true`. */
  reviewerNudge?: boolean;
  /** docketship#4089: the repo's verify command, run in a thread's worktree before the hub settles its done claim. Absent: no gate. */
  verify?: VerifyPolicy;
  /** docketship#4082: windows in which the merge lane lands nothing in this repo, from `merge_freeze` in the repo file. Absent: none. */
  mergeFreeze?: MergeFreeze[];
  /** docketship#4081: the check tiers from `checks` in the repo file. `ready` lists the contexts a PR head must pass; `batch` lists those that run only on a batch's combined tree. Absent: the PR's whole rollup counts. */
  checks?: CheckTiers;
  /** reqts/approvals-policy.md: the approval gates from `approvals` in the repo file, defaults filled in. Absent or empty: no gate, and no behavior change. */
  approvals?: ApprovalGate[];
  /** reqts/approvals-policy.md: `journeys` from the repo file. Absent: features at `verify/features`, run on the sandbox. */
  journeys?: { featuresDir?: string; runner: 'sandbox' | 'cmd'; cmd?: string };
  /** docketship#4084: `merge_batch` from the repo file, defaults filled in. Absent: the lane merges one PR at a time. Batching also needs `checks.batch`. */
  mergeBatch?: MergeBatchPolicy;
  /** docketship#4108: `container` runs a start or fix thread's commands in its own container. Absent: `none`, a launch as before. */
  sandbox?: 'none' | 'container';
  /** docketship#4585: `lesson_promote_after`, the threshold of this repo's Promote card. Absent: `DEFAULT_LESSON_POLICY` (src/core/lesson.ts). */
  lessonPromoteAfter?: { helped: number; stories: number };
}

/** docketship#4084: one repo's batch settings (reqts/merge-batch.md): PRs per batch, how long the first due PR waits, and how long a batch waits for its checks. */
interface MergeBatchPolicy { max: number; formWindowMs: number; testTimeoutMs: number }

/** docketship#4081: one repo's check tiers, as `src/policy/keys.ts` validates them. */
export interface CheckTiers { ready?: string[]; batch?: string[] }

/** docketship#4082: one freeze window, `from` inclusive to `to` exclusive (ISO instants), with the reason the row shows. */
export interface MergeFreeze { from: string; to: string; reason: string }

export const AFTER_PR_VALUES = ['checks', 'ai-review', 'none'] as const;
export type AfterPr = (typeof AFTER_PR_VALUES)[number];

export interface PolicySnapshot {
  /** Keyed `owner/repo`, lowercase. */
  repos: Record<string, RepoPolicy>;
  /** docketship#4092: the workspace ceiling the repos were resolved under. Absent: the default config sets none. */
  ceiling?: { autoMerge?: boolean; risk?: string };
}

/** Deadlines from §5.2, in milliseconds. */
export interface Budgets {
  /** How long T3 has to list a thread, counted from the send of `launchThread` (#530). */
  listedMs: number;
  /** How long steps 4 and 5 may run before `launchThread` is sent; past it a launch that never sent reads `not-listed` (#530). Step 4 measured a 116 s maximum. */
  unsentMs: number;
  firstReplyMs: number;
  /** goal-missed: no `GOAL:` line this long after listing. */
  goalMissedMs: number;
  newMs: number;
  nudgeCap: number;
}

export const DEFAULT_BUDGETS: Budgets = {
  listedMs: 60_000,
  unsentMs: 5 * 60_000,
  firstReplyMs: 10 * 60_000,
  goalMissedMs: 30 * 60_000,
  newMs: 24 * 60 * 60_000,
  nudgeCap: 2,
};

/** docketship#314: a thread that ended with no outcome reads `missing` once it has been quiet this long, whatever its nudge records hold: a nudge that was coming has gone out by then. Before it, a nudge can still be due (a PR's checks hold one back). */
export const SILENT_LIMIT_MS = 2 * 60 * 60_000;

/** The instant a launch with no thread in T3 turns `failed: not-listed` (#530): `listedMs` after the send, or `unsentMs` after the attempt began while `launchThread` has not gone out. */
export function listedDeadlineMs(record: Pick<LaunchRecord, 'attemptedAt' | 'sentAt'>, budgets: Pick<Budgets, 'listedMs' | 'unsentMs'>): number {
  return record.sentAt === null ? Date.parse(record.attemptedAt) + budgets.unsentMs : Date.parse(record.sentAt) + budgets.listedMs;
}

export const DEFAULT_REPO_POLICY: RepoPolicy = {
  stallLimitMs: 30 * 60_000,
  staleAfterMs: 3 * 24 * 60 * 60_000,
  epicStaleAfterMs: 14 * 24 * 60 * 60_000,
  autoMerge: false,
  risk: 'some',
  mergeHold: { hold: [], holdPaths: [], labels: [] },
  storyDefault: 'active',
  autoMergeWindowMs: 6 * 60 * 60_000,
  autostart: null,
  approvalLabels: ['risk/security', 'risk/irreversible', 'compliance/*', 'needs-decision'],
  holds: [],
  trustedAuthors: [],
  afterPr: 'checks',
  reviewStandard: DEFAULT_REVIEW_STANDARD,
  promotionBranch: null,
  fixSkipChecks: [...DEFAULT_FIX_SKIP_CHECKS],
};

export interface Sources {
  github: GithubSnapshot;
  t3: T3Snapshot;
  ledger: LedgerSnapshot;
  policy: PolicySnapshot;
  budgets?: Budgets;
}

// --- Disposition (§3.1) ---

type NeedsOwnerNeed = 'approve' | 'activate' | 'answer' | 'review' | 'define' | 'repro' | 'verify' | 'stopped' | 'done-claimed' | 'verify-failed' | 'promote';

export type Disposition =
  | { kind: 'closed'; how: 'done' | 'dropped'; reviewItems: ReviewItem[] }
  | { kind: 'deferred'; until: string }
  | { kind: 'held'; why: { code: 'on-hold-label'; /** docketship#3490: the label event's actor (null for a deleted account) and time; absent when the read carried no label event. */ by?: string | null; at?: string } | { code: 'marker'; text: string; /** docketship#3494: the status comment's author (null for a deleted account) and time; absent when the read carried no stamp. */ by?: string | null; at?: string } | { code: 'data'; finding: DataFinding } | { code: 'external'; text: string; prs?: PrRef[] } | { code: 'untrusted-author'; login: string | null } }
  | { kind: 'blocked'; refs: IssueRefKey[] }
  | { kind: 'in-review'; prs: PrRef[]; /** docketship#4791: the settled build thread's verify command did not pass. */ verifyUnpassed?: true; /** docketship#4824: the hub recorded no verify run for the settled build thread's done claim. */ verifyNotRun?: true }
  | { kind: 'needs-owner'; need: NeedsOwnerNeed; detail: string; /** docketship#4092: set on a `verify-failed` row, so the page prints the command and the output tail apart. */ verify?: VerifyFailure; /** docketship#1873: set on a `done-claimed` row no hold keeps from closing; the bridge closes the story. */ autoClose?: true; /** docketship#4512: set on an `answer` row of a closed story whose merge sha has an `escalated` post-merge record; the issue is closed on GitHub and the card stays. */ onClosed?: true; /** docketship#3838: set on an `approve` row held by unanswered `## Owner inputs`; the card lists them. */ inputs?: OwnerInput[]; /** What the story does and which Done-when lines automation can run; set on an `approve` row with no `inputs`. */ story?: StoryAsk }
  | { kind: 'ready' };

export interface Annotations {
  stale: { since: string } | null;
  new: boolean;
}

// --- PrFacts and EnvFacts (§4) ---

type ReviewHold = string;

/** docketship#3490: the head sha a merge refusal was recorded at and the attempts the hub spent on that sha. */
export interface MergeRefusalStamp {
  sha: string;
  tries: number;
}

export type PrFacts =
  | { kind: 'closed'; how: 'merged' | 'closed' }
  /** docketship#426: `by` is the author's login, `days` the whole days since the last push (absent when the read carried none), `stale` is set for a draft a non-owner opened that is idle over 7 days. */
  | { kind: 'draft'; by?: string; days?: number; stale?: true }
  /** docketship#1937: every issue the PR closes is already closed, so the PR has nothing left to merge for; the owner closes it or reopens a story. */
  | { kind: 'closing-closed'; closed?: Array<{ ref: string; reason: string | null; at: string | null }> }
  /** docketship#1459: `staleStatus` names the commit status behind a `stale-status` reason, and when it began pending. */
  /** docketship#1605: `stackedOn` is the number of the open PR whose head branch is this PR's base, so its Fix waits for that PR to merge. */
  /** docketship#3488: `failing` names each failing check with its first output line (read for `docketship/done-when` only, null for any other); `base` is the base branch a `conflict` reason names. */
  | { kind: 'red'; why: Array<'checks' | 'stale-status' | 'conflict' | 'changes-requested' | 'queue-ejected' | 'batch-failed'>; staleStatus?: { name: string; since: string }; stackedOn?: number; failing?: Array<{ name: string; line: string | null }>; base?: string }
  /** docketship#3247: `uncomputed` is set when only GitHub's mergeability is outstanding (the checks are not pending). */
  | { kind: 'checking'; uncomputed?: true }
  /** docketship#3490: `refusal` is the head sha a terminal merge refusal was recorded at and the merge attempts the hub spent on it; absent when no refusal is among the holds. */
  | { kind: 'needs-review'; holds: ReviewHold[]; refusal?: MergeRefusalStamp }
  | { kind: 'auto'; mergesAt: string; /** docketship#4844: with `verifyUnpassed`, no verify run has checked a build thread's done claim. */ verifyNotRun?: true; /** docketship#4082: why the merge lane holds this PR (`paused: <reason>` or `frozen until <to>: <reason>`); absent while the lane may merge it. */ held?: string; /** docketship#4823: a closing story's newest verify gate has not passed, so the merge lane skips the PR; `held` says so. */ verifyUnpassed?: true; /** docketship#4863: with `verifyNotRun`, no live thread is left for `due()` to plan a run for, so the hold has no automatic release and the row asks the owner. */ verifyUnreleased?: true }
  /** reqts/merge-queue-enqueue.md: `queued` is set when the PR is in its base branch's merge queue; it waits on GitHub, not on the owner. */
  | { kind: 'mergeable'; queued?: true };

export interface EnvFacts {
  kind: 'env-red';
  branch: string;
  sha: string;
}

/** docketship#425: a pushed branch no PR names. A branch row has no other state: the owner opens it on GitHub. */
export interface BranchFacts {
  kind: 'branch-no-pr';
  author: string | null;
  commits: number;
  /** The last commit's time. */
  lastPushAt: string;
}

export type Facts = Disposition | PrFacts | EnvFacts | BranchFacts;

// --- Work (§3.2) ---

interface ThreadRef {
  threadId: string;
}

export interface LaunchRef {
  threadId: string;
  kind: LaunchKind;
}

export type LaunchFailure = LaunchFailureCode;

/** The wait kind of a step only the owner can take. The value is the legacy token that stored rows and the page read. */
export const OWNER_WAIT = 'james';

/** What a `WAITING ON <KIND>` ending waits for (reqts/thread-endings.md). `checks.pr` is the first PR the text names. */
export type Wait =
  | { kind: 'checks'; pr: PrRef | null }
  /** Close waits share the legacy merge presentation; the trigger distinguishes issue/PR close from a merge claim. */
  | { kind: 'merge'; ref: string; trigger: 'close' }
  | { kind: 'merge'; ref: string; trigger?: never }
  | { kind: 'children' }
  | { kind: typeof OWNER_WAIT }
  | { kind: 'person'; login: string }
  | { kind: 'until'; date: string };

/** #1075: the typed `docketship_report({ state, waitsOn, ref })` a thread calls to report its ending, addressed to a GitHub login. The bridge reads it and classifies without prose regex. */
export interface Report {
  /** `settled` claims the story done; `waiting` ends in a wait. */
  state: 'settled' | 'waiting';
  /** The GitHub login the wait is addressed to; drives whose inbox the row lands in. `null`/absent: not addressed to a person. */
  waitsOn?: string | null;
  /** `#N` or `owner/repo#N` the wait is on (a PR or issue). `null`/absent: no ref. */
  ref?: string | null;
  /** The prose accompanying the report. */
  text?: string | null;
}

/** Which classification path produced an ending: the typed `docketship_report` or the prose fallback (#1075). */
type EndingSource = 'report' | 'prose';

export type Ending =
  | { kind: 'claims-done'; source?: EndingSource }
  /** `parked` marks a question that lives in the story's issue under `## Parked` (#751); the owner answers it there (#755). */
  | { kind: 'question'; text: string; parked?: true; source?: EndingSource }
  | { kind: 'waiting-on'; /** docketship#199: set when `recommendation` came from the thread's `Claude recommends:` line; the card then gets no model read. */ claudeLine?: true; /** The PR of a `checks` wait; null for every other kind. */ pr: PrRef | null; text: string; wait: Wait; source?: EndingSource; /** docketship#3252: set on a `james` wait whose text breaks the 1b question limits; names the sentence and its length. */ limit?: string; /** docketship#55: the recommendation the thread wrote in the message (its `Recommendation:` line, or a "Claude recommends" sentence). Set on an owner wait only; absent when the message holds none. */ recommendation?: string; /** docketship#55: set on an owner wait whose message holds no recommendation, so the thread gets one nudge asking for it. */ unrecommended?: true; /** docketship#55: the first paragraph of the message body above the wait line, for the hub's drafted recommendation. Absent when the body is empty. */ context?: string; /** docketship#24: the fenced shell blocks, absolute paths and links of the thread's newest message, which a card with no brief shows. Absent when the message holds none. */ steps?: import('./message-steps.js').MessageSteps }
  | { kind: 'silent' }
  | { kind: 'missing' }
  | { kind: 'errored'; status: 'failed' | 'interrupted' | 'cancelled' | 'rolled_back'; /** docketship#4067: when the run that failed on a transient outage was requested; set only for an outage error (`isOutageError`). */ outageAt?: string; /** #817: set when the run failed on a provider quota error; `lane` is the lane that ran out, `resetAt` its reset instant if the error named one. */ reason?: 'quota'; lane?: 'claude' | 'openrouter'; resetAt?: string | null; /** #1012: the run's newest error text, so the row can say why instead of only that it failed. */ error?: string | null }
  /** docketship#822: the thread's newest `user_input` question was cancelled (T3 closed it, the owner did not answer) and nothing has run since. */
  | { kind: 'question-cancelled'; text: string }
  /** The thread's worktree directory is gone and its run failed or went idle; `checkedOutAt` is another worktree on the thread's branch, if any. */
  | { kind: 'worktree-missing'; path: string; branch: string | null; checkedOutAt: string | null; repoDir?: string | null };

export type Work =
  | { kind: 'none'; last?: ThreadRef }
  /** `step` names where an unlisted launch is (#554); a listed thread is past both steps. */
  | { kind: 'starting'; launch: LaunchRef; listed: false; step: LaunchStep; since: string }
  | { kind: 'starting'; launch: LaunchRef; listed: true; since: string }
  | { kind: 'working'; thread: ThreadRef; lastActivityAt: string }
  | { kind: 'delegating'; thread: ThreadRef; children: number; lastActivityAt: string }
  | { kind: 'asking'; thread: ThreadRef; question: string; /** docketship#3625: the open request's questions with options. */ questions?: OpenQuestion[] }
  /** `unseen` is set only when true: the owner has not opened the thread since its newest assistant message (#550). `backgroundTasks` is set only when T3 holds local background tasks for the thread (awaited commands/monitors or open subagents), so slot caps still count it. */
  | { kind: 'ended'; thread: ThreadRef; ending: Ending; draining: boolean; unseen?: true; backgroundTasks?: true; /** docketship#58: when a `waiting-on` thread said its last word (its newest assistant message, else the thread's last update). Absent on every other ending. */ endedAt?: string }
  | { kind: 'stalled'; thread: ThreadRef; why: 'no-first-reply' | 'quiet'; since: string }
  | { kind: 'failed'; launch: LaunchRef; why: LaunchFailure; at: string; /** #1045: the disabled instance and project a `config-blocked` record names, parsed from its error text. */ blocked?: { instance: string; project: string }; /** #1931: the step an `internal` record names, parsed from its error text. */ step?: string }
  | { kind: 'unknown'; why: SourceProblem };

export type BusyWork = Exclude<Work, { kind: 'none' | 'unknown' }>;

// --- Row state and presentation (§3.3) ---

export type RowState =
  | { kind: 'busy'; work: BusyWork; facts: Facts }
  | { kind: 'idle'; facts: Facts; t3: 'ok' | 'unknown'; /** Why T3 is unknown; the row label names it. */ t3Why?: SourceProblem };

export type Need = 'answer' | 'stopped' | 'review' | 'approve' | 'verify' | 'accept' | 'fix' | 'merge' | 'close' | 'promote';

export const SECTIONS = ['needs-you', 'running', 'ready', 'draft', 'waiting', 'held', 'proposed', 'epics', 'snoozed', 'tidy', 'done'] as const;
export type Section = (typeof SECTIONS)[number];

export const ACTION_OPS = [
  'open', 'open-pr', 'open-blocker', 'open-issue', 'open-epic', 'open-branch', 'stop', 'reply', 'resolve-conflict', 'resume', 'settle', 'retry', 'dismiss', 'restore', 'retire',
  'start', 'start-new', 'start-attempts', 'keep-attempt', 'answer', 'answer-with-text', 'review', 'define', 'repro', 'verify', 'unblock', 'fix', 'thread-on-this', 'discuss',
  'approve', 'activate', 'release', 'undefer', 'reopen', 'close', 'snooze', 'unsnooze',
  'mark-reviewed', 'close-pr', 'rerun-checks', 'merge', 'merge-now', 'accept-item', 'file-follow-up', 'answer-input', 'flag', 'bind', 'cancel', 'move-to-top', 'start-now', 'comment-line', 'turn-on', 'promote', 'retire-lesson', 'open-lesson', 'open-evidence',
] as const;

export type ActionOp = (typeof ACTION_OPS)[number];

/** The four menu groups, in display order (reqts/row-actions-ux.md §1). */
export type ActionGroup = 'state' | 'thread' | 'goto' | 'manage';
export const ACTION_GROUPS: readonly ActionGroup[] = ['state', 'thread', 'goto', 'manage'];

export interface Action {
  op: ActionOp;
  /** Set when the button shows disabled; the reason is the tooltip. */
  disabled?: string;
  /** Set when the click asks for confirmation first. */
  confirm?: string;
  /** docketship#4075: where a link op of a `lesson:` row goes. Other rows find their links in the row's own facts. */
  href?: string;
}

export interface Presentation {
  section: Section;
  need?: Need;
  label: string;
  expect?: string;
  /** The op that moves the row on the owner's decision; always one of `actions`. A `needs-you` row has one unless T3 is unreadable (reqts/row-actions-ux.md §1). */
  primary?: ActionOp;
  actions: Action[];
  /** docketship#4217: set on an attempt-group row that asks the owner; the reply goes to this attempt's thread. */
  replyTo?: { threadId: string; index: number };
  /** A `needs-you` row's decision for the owner (the owner, 2026-11-11): the question, why it is his, the options with what each does, and Claude's pick when the facts settle it. */
  decision?: Decision;
  /** docketship#4067: set when the hub moved the row out of needs-you because its cause cleared; the page's "Cleared since your last visit" strip lists it. `ref` is `#1730`; `text` the cause in the strip's words. */
  cleared?: { kind: 'closed' | 'merged' | 'retried' | 'other'; ref: string; text: string };
  /** docketship#58: the thread stopped on a hub fault (`id`) that was fixed at `fixedAt`, before which the thread ended; the card reads as stale and the page offers one restart for every card of the fault. */
  staleFault?: { id: string; fixedAt: string };
}

/** docketship#61 / #182: the input of the model read behind a drafted recommendation: the card's question, its why, its options and the text the card holds. `thread` and `prBody` are absent when the card has no such text. */
export interface RecommendationRead {
  question: string;
  why: string;
  options: Array<{ op: ActionOp; label: string; outcome: string }>;
  thread?: string;
  prBody?: string;
  /** The branch the card's PR merges into, so Haiku's After this names it; absent on a card with no PR. */
  base?: string;
  /** The story's title, its epic's title and its Done-when outcome, one per line; absent when the card has none. */
  story?: string;
  /** docketship#184: what the same call reads for the card's What it changes, Risk and After this. */
  insight?: InsightRead;
}

/** docketship#184: a card's Risk: the level and reversibility the model picked, with the reason the code built from the card's facts. */
export interface CardRisk {
  level: 'low' | 'some' | 'high';
  reversible: boolean;
  reason: string;
}

/** docketship#184: the input of the insight questions. TypeSafe answers choices, so `changes` and `after` are candidate sentences the code built and `reason` is the Risk's sentence. */
export interface InsightRead {
  story?: string;
  epic?: string;
  diff?: { files: number; added: number; removed: number };
  changes: string[];
  after: string[];
  reason: string;
}

export interface Decision {
  question: string;
  why: string; /** docketship#3838: the unanswered `## Owner inputs` the approve card lists, each with an input box (or a Run block when it carries a command). */ inputs?: Array<{ text: string; command?: string }>; /** What the story does and its Done-when lines, marked build or owner; set on an Approve card, which shows them in place of the title line. */ story?: StoryAsk;
  /** `disabled` is the reason a button shows disabled (docketship#3189: Merge while CI at the head is not green). */
  options: Array<{ op: ActionOp; label: string; outcome: string; disabled?: string; /** Text the op sends with the press (an instruction for a new thread). */ text?: string }>;
  /** The owner, 2026-11-12: the brief's Options in AskUserQuestion's shape (`<!-- docketship:questions -->`); the card renders one group per question and sends every pick in one press. Absent: the card parses the prose Options. */
  questions?: Array<{ question: string; header: string; multiSelect: boolean; options: Array<{ label: string; description: string; op?: string }> }>;
  pick?: ActionOp;
  /** The owner, 2026-11-18: the class the question's leading tag named (`spend`, `mech-eng`), shown as a chip; the headline drops the tag. */
  tag?: string;
  /** The owner, 2026-11-18: the question is a step only the owner can do; the card reads "Do: <step>" with one Done button. */
  task?: { step: string };
  /** docketship#4075: the facts the Promote to rule card shows (reqts/mockups/lessons-2026-11-24.html section 1). Set only on a `lesson:` row. */
  lesson?: LessonCardFacts;
  /** docketship#3189: the brief the thread wrote for this question, current at the PR's head. Absent when none exists or it is stale. */
  brief?: BriefParts;
  /** docketship#3257: the Run step the thread wrote when it asks the owner to run something: the step, its resolved gate and the block the hub built. Absent when none exists. `ownerRun` (2026-11-13): the commands, where, when, changes and paste-back text of the brief's `Run:` part; absent when the brief names none or `run` carries the step. */
  run?: RunCard; ownerRun?: import('./owner-run.js').OwnerRun; /** docketship#4481: set on the card of a post-merge run that waits on the owner's deploy: the repo, PR and merge sha it waits on and the Run step's command. The card stays while its story is closed. */ deployWait?: { repo: string; pr: number; mergeSha: string; command?: string };
  /** docketship#24: the commands, paths and links of the thread's last message, set on a waiting-on card with no current brief. */
  lastMessage?: import('./message-steps.js').MessageSteps;
  /** docketship#3189: set instead of `brief` on a PR card with no current brief, e.g. `No brief for 6bb6a3f: Start review writes one`. */
  noBrief?: string;
  /** docketship#3574: Claude's recommendation on a held PR with no current brief, in the brief Recommendation's shape (the option's label first, then the reason). */
  recommendation?: string;
  /** docketship#55: set (to the label "drafted from the thread and PR") when `recommendation` comes from the hub's model read because the thread and its brief wrote none. Absent when the thread's own text stands. */
  recommendationDrafted?: string;
  /** docketship#61 / #182: what a model reads to pick the option the recommendation names: the card's question, why, options, the thread's last message and the PR body. Set on a card whose thread and brief wrote no recommendation and that has an option and a question; the hub strips it after the read (`withRecommendationPick`). */
  recommendationRead?: RecommendationRead;
  /** docketship#184: what the card changes (a PR card's diff stat, with the sentence the model picked before it), how risky it is, and what happens after. Each is absent when nothing backs it. */
  changes?: string;
  risk?: CardRisk;
  after?: string;
  /** docketship#3189: what the hub holds about the PR, so the card never depends on the thread alone. */
  facts?: DecisionFacts;
  /** docketship#4067: the card's History section, newest first: a merge refusal whose cause cleared, a retry the hub made on its own. Absent when none happened. */
  history?: string[];
  /** docketship#4067: the thread wrote this question itself (`answerFrame`); its text, so the hub can ask TypeSafe to pick a plainer one. */
  threadAsk?: string;
  /** docketship#57: the thread's own question, kept when it failed the question lint and the hub drafted `question` from the ending. The Story fold shows it; `threadAsk` is then absent. */
  threadQuestion?: string;
  /** docketship#4067: what TypeSafe said about the thread's ask: its escalation risk (absent for none), whether the ask is still pending, and the thread's own words. */
  askRewrite?: { escalation?: string; pending: boolean; threadWords: string };
  /** docketship#26: where a story stands next to the ask: each Done-when line met (its box is ticked) or unmet, and each linked PR with its state. Set on a story card that has either. */
  progress?: StoryProgress;
  /** docketship#4067: the owner-approved card (`ApprovedCard`): head, color, chips, steps, recommendation and option labels. Set only on a card the 2026-11-24 sheet names. */
  approved?: { head: string; meta: string; tone: string; chips: Array<{ text: string; kind: string }>; steps: string[]; recommendation?: string; options: Array<{ label: string; op?: string }> };
}

/** docketship#26: the Story fold's facts. A Done-when line is met when its box is ticked; a line with no checkbox is unmet. */
export interface StoryProgress {
  doneWhen: Array<{ tag: string; text: string; kind: 'build' | 'owner'; met: boolean }>;
  prs: Array<{ number: number; state: 'open' | 'merged' | 'closed' }>;
}

/** docketship#4075: what the Promote to rule card shows about its lesson. `firstSeen.on` is a UTC date; `from` names the thread or file the lesson came from. `stalePr` is the rule PR that stayed open past 14 days. */
export interface LessonCardFacts {
  id: string;
  repo: string;
  paths: string[];
  helped: number;
  harmed: number;
  stories: number;
  /** docketship#5317: the rule's text (the lesson's own `text`, what the rule file will hold), so the card shows what is promoted and not only the lesson's title. */
  text: string;
  rulePath: string;
  firstSeen: { on: string; from: string };
  stalePr?: PrRef;
}

/** docketship#3189: the hub's own facts about a held PR. `added` and `removed` are null when the read carried no line counts. */
export interface DecisionFacts {
  ci: { state: Checks; sha: string | null };
  heldFiles: Array<{ path: string; added: number | null; removed: number | null }>;
  size: { files: number; added: number | null; removed: number | null; truncated: boolean };
  createdAt: string;
  closes: string[];
  /** docketship#54: the first paragraph of the PR body; absent when the body has none. */
  summary?: string;
  /** docketship#54: the head's checks counted under the repo's required checks; absent when the read carried no check contexts. */
  checks?: { passing: number; failing: number; pending: number; failingNames: string[] };
  /** docketship#54: each merge hold that matched, with the repo policy's reason for it. */
  holds?: Array<{ rule: string; reason: string }>;
  /** docketship#54: a promotion PR's commit headlines, which are the titles of the PRs merged into the base since the last release. */
  releases?: string[];
}

export interface PresentAnnotations {
  snoozed: { until: string | null } | null;
  goalMissed: boolean;
  /** The marker reason of a story its thread parked (a `blocked` or `needs-input` marker after a run that ended with a GOAL line); absent otherwise. */
  parked?: string;
  /** #839: the bridge's one retry of a stuck story run. `retrying`: it started one and the stuck state has not changed yet. `exhausted`: it is spent and the story is stuck again. `due` (docketship#4856): a cut-off run whose one relaunch has not been sent yet. Absent: none of these. */
  retry?: 'due' | 'retrying' | 'exhausted';
  /** docketship#1694: set with `retrying` when the bridge waits out a config-fault pause; the instant (ISO) it retries. */
  retryAfter?: string;
  /** docketship#1935: set on a row waiting out a config-fault pause that the bridge will not retry at the pause's end; why it skips the retry (an open closing PR, a parked question, a blocking label). Absent: nothing skips it. */
  retrySkip?: string;
  /** docketship#1609: why the bridge's one restore of this story's missing worktree failed; absent when it has not failed. */
  restoreFailure?: string;
  /** docketship#1609, #4313: the #838 cleanups that covered this story, oldest first, set while its issue is unchanged since the newest. The row label names what they left. */
  cleanupCovers?: ReadonlyArray<{ movedAt: string; problem: string }>;
  /** docketship#4313: the story issue's last update, which `cleanupHold` reads beside `cleanupCovers`. */
  issueUpdatedAt?: string;
  /** docketship#3466: a PR row's thread used this many nudges (the cap), so the hub sends it no more rebase replies. Absent while it has nudges left. */
  nudgeCapSpent?: number;
  stale: Annotations['stale'];
  new: boolean;
  /** A story row in `waiting` whose PR has its own row. */
  inReviewHidden: boolean;
}

/** docketship#4101: one attempt on its story's row: the launch that started it, the Work its own thread reads and the open PR on its branch (`owner/repo#N`). */
export interface AttemptRow {
  index: number;
  subject: SubjectKey;
  threadId: string;
  branch: string;
  model: string;
  work: Work;
  pr: string | null;
  /** docketship#4102: the open PR's changed lines and files, summed from its file stats; null with no PR or no stats read. */
  diff: { additions: number; deletions: number; files: number } | null;
  /** docketship#4102: the open PR's check rollup; null with no PR. */
  checks: Checks | null;
  /** docketship#4102: the runs of the attempt's own threads. The budget log counts turns per story, not per thread, so a run stands for a turn here. */
  turns: number;
  /** docketship#4103: true on the attempt the owner kept; absent on every other attempt. */
  kept?: true;
  /** docketship#4724: true on every attempt when the group's stored decision is `abandoned` (docketship#4213); absent otherwise, including a group that only derives `all-failed`. */
  abandoned?: true;
  /** docketship#4103: true when the attempt's thread has no live life left in T3 (settled, archived, deleted) or it has none; absent while it is live. */
  settled?: true;
  /** docketship#4698: true on an attempt with an open PR while the group is comparing, the only state the Keep this one button is offered in; absent otherwise. */
  keepable?: true;
}

export interface Row {
  key: SubjectKey;
  kind: SubjectKind;
  repo: string;
  title: string;
  url: string;
  state: RowState;
  presentation: Presentation;
  annotations: PresentAnnotations;
  /** Hidden rows are computed but not listed (§3.3 `inReviewHidden`). */
  hidden: boolean;
  /** docketship#4101: one entry per attempt of the story's attempt group, in index order; absent on every other row. */
  attempts?: AttemptRow[];
  /** STL-2: a story or epic row's state name (`Answer`, `HeldOnHold`) and the id of the table row that decided it (`decision-over-review`), as `packages/core` names them. The row log records both. Absent on a PR, env or hand row. */
  decided?: { by: string; state: string };
}

export interface ActionRequest {
  subject: SubjectKey;
  op: ActionOp;
}

export type AdmitResult = { ok: true } | { ok: false; reason: string };

// --- Automation (§5.3) ---

/** One closed story of an epic the github class closes: its ref, title and how GitHub closed it (null when GitHub gave no reason). */
export interface EpicCloseStory {
  ref: string;
  title: string;
  closedAs: 'completed' | 'not planned' | null;
}

export type AutomationAction =
  | { rule: 'settle-superseded' | 'settle-blocked' | 'settle-untyped' | 'settle-hand'; threadId: string; subject: SubjectKey }
  /** docketship#5286: the thread's issue or PR reads closed or merged and every condition of the closed-subject sweep holds (`closed-sweep.ts`). */
  | { rule: 'settle-closed'; threadId: string; subject: SubjectKey }
  /** docketship#4321: `claim` is the done claim's message id, set when an earlier settle of the thread is on record; it keys the record, so the send claim of the earlier settle does not hold this one. */
  | { rule: 'settle-on-done'; threadId: string; subject: SubjectKey; claim?: string }
  | { rule: 'settle-stalled'; threadId: string; subject: SubjectKey; messageId: string; ordinal: number }
  | { rule: 'settle-undelivered'; threadId: string; subject: SubjectKey }
  /** docketship#1873: the bridge closes the story whose thread settled saying the Done-when holds and whose row reads `done-claimed` with `autoClose`. */
  | { rule: 'close-claimed'; threadId: string; subject: SubjectKey }
  /** The github class closes an epic whose stories are all closed, whose verify run passed (docketship#4857) and that no hold keeps; `stories` is what the close comment lists, and `reason` is how the epic closes. */
  | { rule: 'close-epic'; subject: SubjectKey; reason: 'completed' | 'not planned'; stories: EpicCloseStory[] }
  /** docketship#4857: the github class closes an open PR whose closing `stories` all closed as completed, once GitHub shows that another merged PR closes each one. */
  | { rule: 'close-superseded'; subject: SubjectKey; pr: PrRef; stories: string[] }
  | { rule: 'settle-guard'; threadId: string; subject: SubjectKey; guard: 'budget' | 'stop-cap'; reason: string }
  | { rule: 'guard-ask'; threadId: string; subject: SubjectKey; /** The ask gate's denial, sent to the thread as its next turn. */ text: string; /** A hash of the denied question. */ key: string }
  | { rule: 'settle-cancelled'; threadId: string; subject: SubjectKey; ordinal: number; cleanup: boolean; actor?: string }
  | { rule: 'stop-wakes'; threadId: string; subject: SubjectKey; pr: PrRef; /** The newest assistant message the lookup answers; a failed lookup is recorded against it. */ messageId?: string }
  | { rule: 'goal'; threadId: string; subject: SubjectKey; messageId: string; condition: string }
  /** docketship#4089: run the repo's `verify` command in the thread's worktree for the done `claim` (the id of the thread's newest assistant message). `expire` records a run past its deadline instead. `previousSha` is the head the first attempt failed at. */
  | { rule: 'verify-gate'; threadId: string; subject: SubjectKey; claim: string; repo: string; branch: string | null; cmd: string; timeoutMs: number; attempt: 1 | 2; previousSha: string | null; expire?: true }
  /** docketship#4089: the first failed verify run's output, sent to the thread once. */
  | { rule: 'verify-feedback'; threadId: string; subject: SubjectKey; claim: string; text: string }
  | { rule: 'wake'; threadId: string; subject: SubjectKey; pr: PrRef; text: string; value: string; recoveryHead?: string; sourceMessageId?: string; wakeHead?: string }
  | { rule: 'nudge'; threadId: string; subject: SubjectKey; count: number; /** The newest assistant message the nudge answers; the cap counts once per id. */ messageId?: string; /** #1090: the story's progress fingerprint at the nudge; the record stores it so the next nudge compares. */ fingerprint?: string; /** docketship#3256: the turn's text when it is not the ending nudge: the 1b limit a WAITING ON JAMES question breaks. */ text?: string; /** docketship#5286: the ref the thread waits on; the runner sends the message only after it reads the ref closed. */ closedRef?: { repo: string; number: number } }
  | { rule: 'auto-merge'; subject: SubjectKey; pr: PrRef; headSha: string }
  /** reqts/reviewer-nudge-72h.md: the github class comments once on a PR that waited 72 hours on `reviewers`; `since` is the wait's start and `text` the comment. */
  | { rule: 'reviewer-nudge'; subject: SubjectKey; pr: PrRef; reviewers: string[]; since: string; text: string }
  /** reqts/approvals-policy.md: the github class comments on the PR or story `target` that waits on the `approvals:` gate `gate`; `window` is the PR's head sha, or `story`. */
  | { rule: 'approval-nudge'; subject: SubjectKey; target: { kind: 'pr' | 'issue'; repo: string; number: number }; gate: string; window: string; text: string };

// --- Key helpers ---

/** The line a Start thread ends its first reply with. */
export const GOAL_LINE = /^\s*GOAL:/m;

export const storyKeyOf = (repo: string, number: number): SubjectKey => `story:${repo}#${number}`;
export const epicKeyOf = (repo: string, number: number): SubjectKey => `epic:${repo}#${number}`;
export const prKeyOf = (repo: string, number: number): SubjectKey => `pr:${repo}#${number}`;
export const envKeyOf = (repo: string, branch: string): SubjectKey => `env:${repo}@${branch}`;

// --- zod schemas (§7) ---
// The shell parses a T3 thread, a source problem or a ledger record with these at its boundary; `deriveRows` trusts what it is given.
// Each type below derives from its schema with `z.infer`, so the two cannot drift apart. The snapshot, issue and PR shapes are plain
// interfaces: production code builds them and never parses them.

const Iso = z.string();

const SourceProblemSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('rate-limited'), resetAt: z.string() }),
  z.object({ kind: z.literal('auth') }),
  z.object({ kind: z.literal('network') }),
  z.object({ kind: z.literal('server-error') }),
  z.object({ kind: z.literal('lagging') }),
  /** #1118: the whole repo cannot be read (a stale tracker, a transfer, auth); unlike `lagging`, this is not a single stale issue. */
  z.object({ kind: z.literal('repo-unreadable'), repo: z.string(), tracker: z.string().nullable(), message: z.string() }),
  z.object({ kind: z.literal('t3-db-missing') }),
  z.object({ kind: z.literal('t3-db-locked') }),
  z.object({ kind: z.literal('t3-schema-changed') }),
]);
export type SourceProblem = z.infer<typeof SourceProblemSchema>;

const RunFactsSchema = z.object({
  status: z.enum(RUN_STATUSES),
  ordinal: z.number(),
  requestedAt: Iso,
  /** The run's id in T3's run projection; null when the database has no such column or the row has no value. */
  runId: z.string().nullable(),
  /** #817: the run's newest `error` item message; absent or null when the run recorded none. */
  error: z.string().nullable().optional(),
});
export type RunFacts = z.infer<typeof RunFactsSchema>;

const PullRequestLinkSchema = z.object({
  repo: z.string(),
  number: z.number(),
  source: z.enum(['manual', 'created', 'agent', 'stack', 'branch', 'stack-dismissed']),
});
export type PullRequestLink = z.infer<typeof PullRequestLinkSchema>;

const SubagentFactsSchema = z.object({ status: z.string(), childThreadId: z.string().nullable() });
export type SubagentFacts = z.infer<typeof SubagentFactsSchema>;

const MessageFactsSchema = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant', 'system']),
  createdAt: Iso,
  text: z.string(),
  streaming: z.boolean(),
  /** `payload.createdBy`; docketship's own messages carry it. */
  createdBy: z.string().nullable(),
});
export type MessageFacts = z.infer<typeof MessageFactsSchema>;

/** docketship#1343: a machine's T3 as the holder names it: T3's own environment id (null when the holder could not read it) and the label the holder shows for the machine. */
const ThreadMachineSchema = z.object({ t3Id: z.string().nullable(), label: z.string() });

/** docketship#3625: one question of a pending AskUserQuestion request, with the options the thread offered. */
const OpenQuestionSchema = z.object({
  question: z.string().min(1),
  header: z.string(),
  multiSelect: z.boolean(),
  options: z.array(z.object({ label: z.string().min(1), description: z.string() })).min(2),
})
export type OpenQuestion = z.infer<typeof OpenQuestionSchema>

export const ThreadFactsSchema = z.object({
  threadId: z.string(),
  createdAt: Iso,
  updatedAt: Iso,
  settledAt: Iso.nullable(),
  archivedAt: Iso.nullable(),
  deletedAt: Iso.nullable(),
  /** `payload.lastVisitedAt`: when the owner last opened the thread in T3; null until he has. */
  lastVisitedAt: Iso.nullable(),
  /** docketship#3231: `payload.pinnedAt`, when the owner pinned the thread in T3. Absent from a source that does not read it. */
  pinnedAt: Iso.nullable().optional(),
  /** docketship#3231: `payload.autoSettleDisabledAt`, when the owner marked the thread "Do not settle" in T3. */
  autoSettleDisabledAt: Iso.nullable().optional(),
  /** docketship#5286: whether a user message of the thread, over all of them, was typed in a T3 client, or a runtime request was answered or approved. Absent: the source cannot tell. */
  ownerTyped: z.boolean().optional(),
  /** docketship#5286: beside `ownerTyped: false`, the ids of the later user messages the T3 server sent as the user. */
  serverUserMessages: z.array(z.string()).optional(),
  /** docketship#5398: `payload.opens.openedAt`, when the owner last opened a `dk.` thread in T3; null until he has. Absent: the source cannot tell. */
  openedAt: z.string().nullable().optional(),
  /** docketship#5286: `payload.snoozedUntil`, when the owner snoozed the thread in T3. */
  snoozedUntil: z.string().nullable().optional(),
  branch: z.string().nullable(),
  /** `lineage.relationshipToParent`; a `subagent` never binds. */
  relationshipToParent: z.string().nullable(),
  parentThreadId: z.string().nullable(),
  pullRequests: z.array(PullRequestLinkSchema),
  runs: z.array(RunFactsSchema),
  /** The newest message first. May hold only the latest few; core reads the newest assistant and user message and the newest message of any role. */
  messages: z.array(MessageFactsSchema),
  /** A pending `user_input` request and its question, or null. */
  openUserInput: z.string().nullable(),
  /** docketship#3625: the pending request's questions that offer 2 or more options, for the card's buttons; absent or empty when none does. */
  openQuestions: z.array(OpenQuestionSchema).optional(),
  /** docketship#2958: the newest `docketship_ask` block in the thread's messages (`parseAsk`), or null/absent when none. */
  openAsk: AskSchema.nullable().optional(),
  /** docketship#822: the thread's newest `user_input` request, when it was cancelled; absent or null otherwise. `askedAt` is when it was created, `cancelledAt` when T3 cancelled it. */
  cancelledUserInput: z.object({ text: z.string(), askedAt: z.string(), cancelledAt: z.string() }).nullable().optional(),
  subagents: z.array(SubagentFactsSchema),
  /** The newest tool call still running (a shell command reads `Bash`), or null/absent when none is. */
  openTool: z.object({ name: z.string(), since: z.string() }).nullable().optional(),
  /** Count of local background tasks T3 holds for this thread (awaited commands/monitors or open subagents; PR watches excluded). Absent when 0 or unread. */
  pendingBackgroundTasks: z.number().int().positive().optional(),
  /** `updated_at` of the newest timeline item (tool call, reasoning, message). Read only for a running thread with no assistant message; null/absent otherwise. */
  latestItemAt: z.string().nullable().optional(),
  /** Some finished assistant message of the thread, in or beyond `messages`, carries a GOAL line. Absent reads as false. */
  goalLineSeen: z.boolean().optional(),
  /** The thread's `worktreePath` is absent on disk. `repoDir` is the thread's project checkout (T3's `workspace_root`), where git runs to restore the folder; a T3 worktree sits outside its repo, so the path's own parent is no repository. `checkedOutAt` is another worktree that holds the thread's branch (Restore cannot add it); null when none does. Absent or null when the worktree exists. */
  missingWorktree: z.object({ path: z.string(), checkedOutAt: z.string().nullable(), repoDir: z.string().nullable().optional() }).nullable().optional(),
  /** #896: a hash of this thread's facts, computed once when the source builds or replaces the thread; a row's cache key reads it instead of the facts. Absent when the facts did not come from `t3-source`. */
  version: z.string().optional(),
  /** #896: the remote T3 environment that listed this thread (the configured environment id); absent for a local thread. */
  environmentId: z.string().optional(),
  /** #1351: the instant of the last good read of the remote environment, set when its latest read failed and these facts are that earlier read; absent for a live read. */
  lastGoodAt: Iso.optional(),
  /** docketship#1343: the T3 that runs this thread, written by the lease holder when it publishes the thread to the store; a bridge's own T3 read never sets it. */
  machine: ThreadMachineSchema.optional(),
});
/** One T3 thread as `t3-source` reads it. */
export type ThreadFacts = z.infer<typeof ThreadFactsSchema>;

export const LaunchRecordSchema = z.object({
  threadId: z.string(),
  subjectKey: z.string(),
  kind: z.enum(LAUNCH_KINDS),
  commandId: z.string().nullable(),
  attempts: z.number(),
  branch: z.string().nullable(),
  createdAt: Iso,
  attemptedAt: Iso,
  /** When the current attempt sent `launchThread` (#530); null until it does. */
  sentAt: Iso.nullable(),
  /** The step the current attempt is on (#554); written under the repo lock by the starter. */
  step: z.enum(['worktree', 'thread']),
  errorCode: z.enum(LAUNCH_FAILURE_CODES).nullable(),
  errorText: z.string().nullable(),
  dismissedAt: Iso.nullable(),
  /** docketship#746: set when the bridge's autostart tick pressed Start (the launch args' `overrides.autostart`); absent for a click. */
  autostart: z.literal(true).optional(),
  /** docketship#838: a cleanup launch's covered stories (the launch args' `overrides.cleanup[].key`); every one binds to the thread. Absent for any other launch. */
  covers: z.array(z.string()).optional(),
  /** docketship#4313: the problem each covered story's row showed when the cleanup was sent (the launch args' `overrides.cleanup[].problem`), in `covers` order; absent when the args name none. */
  coverProblems: z.array(z.string()).optional(),
  /** #896: the remote T3 environment the launch ran on (the launch args' `overrides.environmentId`); absent for a local launch. */
  environmentId: z.string().optional(),
  /** docketship#1932: the build id of the bridge that recorded the failure; null for a failure recorded before the column existed or for a launch that has not failed. */
  failedBuild: z.string().nullable().optional(),
  /** docketship#4074: the ids of the lessons the launch's brief carried (`reqts/lessons.md` § Counters); absent when it carried none. */
  lessons: z.array(z.string()).optional(),
  /** docketship#4405: the machine a hub launch was sent to, where a Retry of a `not-listed` launch goes again. Absent on a bridge's record and on one written before it. */
  machine: z.string().optional(),
});
/**
 * A row of the `launch` table (§5.2). `args` is what a repeat of steps 4 and 5 needs to rebuild the launch (the row, the chosen model).
 * It is opaque to the ledger and outside the schema: the launch ledger's rows carry it and a record read from the shared store does not.
 */
export type LaunchRecord = z.infer<typeof LaunchRecordSchema> & { args?: unknown };

export const AutomationRecordSchema = z.object({
  threadId: z.string(),
  rule: z.union([z.enum(RULE_NAMES), HealRuleSchema]),
  /** The message id, PR head sha, or other key the rule's cap counts on. */
  key: z.string().nullable(),
  /** For `wake`: the checks and mergeability recorded at the last wake. For `retry` (#839) and `fix` (#823): `failed` when the bridge's launch itself threw. */
  value: z.string().nullable(),
  at: Iso,
  /** The T3 message id the action sent, so the nudge count can tell docketship's own turn from the owner's reply. */
  messageId: z.string().nullable().optional(),
  /** #896: `pending` until the send succeeds, then `sent`; `dropped` when the action was no longer due at a retry. Every status counts the action as spent. Absent on a record being written: the ledger stores `sent`. */
  status: z.enum(['pending', 'sent', 'dropped']).optional(),
  /** #896: sends so far, the first included. Set by the ledger on read. */
  attempts: z.number().optional(),
  /** When the latest send began; absent on records created before durable wake retries. */
  attemptedAt: Iso.optional(),
  /** docketship#4273: the error text of the latest failed send; a resend that fails with the same text is dropped. Absent until a send fails. */
  lastError: z.string().optional(),
  /** #896: the command id the send used (and a retry reuses). Set by the ledger on read. */
  commandId: z.string().optional(),
  /** #896: what a retry needs to rebuild the send. Written with a `pending` record. Not validated here: the shared ledger passed it through unchecked before this schema carried it. */
  payload: z.custom<AutomationPayload>().optional(),
  /** docketship#4768: on a `done-check` record, the `doneCheckDigest` of each issue the PR closed when the run started, by subject key. Absent on a record written before it, and for a PR that closes no issue the hub holds. */
  doneWhen: z.record(z.string(), z.string()).optional(),
  /** docketship#4797: on a `post-merge` record with value `unset-variable`, each red item and why the runner could not run it. */
  unsetVariableItems: z.array(z.object({ item: z.string(), reason: z.string() })).optional(),
});

export type AutomationRecord = z.infer<typeof AutomationRecordSchema>;
export type UnsetVariableItem = NonNullable<AutomationRecord['unsetVariableItems']>[number];

export const SnoozeRecordSchema = z.object({
  subjectKey: z.string(),
  until: Iso.nullable(),
  /** The disposition fingerprint at snooze time; a row whose fingerprint differs wakes. */
  fingerprint: z.string(),
});
export type SnoozeRecord = z.infer<typeof SnoozeRecordSchema>;

/** docketship#3838: one `## Owner inputs` item: the text, the fenced command nested under it when it has one, and whether an answer is recorded. */
export interface OwnerInput { text: string; command?: string; answered: boolean }

/** The part of a story an Approve card shows: its outcome sentence and Done-when lines (`storyAskFacts`, src/core/story-ask.ts). `build` lines are `test`, `cmd` and `journey`; any other tag is the owner's. */
export interface StoryAsk { outcome: string; doneWhen: Array<{ tag: string; text: string; kind: 'build' | 'owner'; /** docketship#4616: the line is written `- [ ]`. Absent: ticked, or a line with no checkbox. */ unticked?: true; /** docketship#26: the line is written `- [x]`. Absent: unticked, or a line with no checkbox. */ ticked?: true }> }
