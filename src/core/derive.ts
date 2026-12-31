// Row lifecycle (reqts/row-lifecycle.md §1.1, §7): rows(t) = derive(github, t3, ledger, policy, t). Pure: the same
// sources and `now` return the same rows, in subject-key order, and the earliest instant a row changes with the clock alone.
import { CONFIG_FAULT_PAUSE_MS } from './config-block.js';
import { BRANCH_NO_PR_MAX_AGE_MS, branchFacts, closeHold, epicFacts, envFacts, prFacts, STANDING_LABEL, storyAnnotations } from './facts.js';
import { draftNextDayAt } from './draft-pr.js';
import { attemptHoldOf, currentGroup, groupWork, isAttemptSubject, type AttemptMember } from './attempt-launch.js';
import { attemptPrOf, deriveGroup, type AttemptGroupInput, type AttemptPr } from './attempt-group.js';
import { storyNumberOfBranch } from './story-branch.js';
import { evaluateEpic } from '../../packages/core/src/epic-state.js';
import { deferredEnd, type DoneClaim, type StoryStateName } from '../../packages/core/src/story-rows.js';
import { evaluateStory } from '../../packages/core/src/story-state.js';
import {
  storyKeyOf,
  type AttemptRow,
  type PrSnapshot,
  DEFAULT_BUDGETS,
  SILENT_LIMIT_MS,
  DEFAULT_REPO_POLICY,
  GOAL_LINE,
  listedDeadlineMs,
  type Annotations,
  type AutomationRecord,
  type Facts,
  type IssueFacts,
  type LaunchRecord,
  type PresentAnnotations,
  type RepoPolicy,
  type Row,
  type RowState,
  type SnoozeRecord,
  type SubjectKey,
  type ThreadFacts,
  type Work,
  type Sources,
  type StoryProgress,
} from './model.js';
import { questionFingerprint } from './answer-pass.js'; import { hashOf } from './hash.js';
import { mergeTries, spentMergeRecord } from './merge-spent.js';
import { freezeEdges, laneHoldOf, laneSubject, WORKSPACE_LANE } from './merge-pause.js';
import { outageHolds } from './outage-retry.js';
import { baseShaOf, STORY_REOPENED_RULE, stuckPrWaitOf } from './stuck-automation.js';
import { leaveNeedsYou } from './red-card.js';
import { MERGE_CLEARED_RULE, plainRefusal, refusalHistory } from './merge-refusal.js';
import { prDecisionInput } from './decision.js';
import { present } from './present.js';
import { createFullLookup, type SourceLookup } from './source-lookup.js';
import { cleanupCoversOfSubject, isCutOff, retryStateOf } from './retry.js';
import { closedPostMergeAsk } from './closed-post-merge-ask.js';
import { activeRun, bind, claimsStoryDone, currentThread, lastActivityAt, newestAssistantMessage, nudgeCountOf, settledClaimsDone, withoutDoneReviewAsk, work } from './work.js';
import { ownerName } from './owner.js'
import { briefActivityOf } from './brief-activity.js'
import { VERIFY_NOT_RUN_HOLD, noRunComesFor, uncheckedClaimThreads, verifyArmedSubject, verifyCloseHold, verifyFailureDetail, verifyFailureOf, verifyMergeHold, workingBuildThreadUntil } from './verify-gate.js'

/** What one subject's row was computed from, and how long it stays right. */
/** A busy story's work, as a PR row that closes it takes it. */
interface BusyStoryWork {
  threads: readonly ThreadFacts[];
  launches: LaunchRecord[];
  /** docketship#4856: the story's cut-off thread while its one relaunch is due or sent; a PR row showing that thread waits for it too. */
  relaunch?: { threadId: string; state: 'due' | 'retrying' };
}

interface RowCacheEntry {
  hash: string;
  /** The row before the §3.3 hidden pass; null when the subject has no row (a closed PR, a green env). */
  row: Row | null;
  /** The story's threads and launches a PR row may take (§3.4 rule 4); null when the story is not busy. */
  busy: BusyStoryWork | null;
  /** When the row was computed; a clock that steps back past it recomputes the row. */
  at: number;
  /** The clock instants the row owns. The entry is reusable while `now` is before the earliest. */
  timers: number[];
  /** The cheap identity of a settled closed issue the row was last confirmed for (`settledKeyOf`); null for any other row. */
  settled: string | null;
}

/** Rows kept between `deriveRows` calls. One cache belongs to one runtime; it holds no state a restart would lose. */
export interface RowCache {
  entries: Map<SubjectKey, RowCacheEntry>;
  /** The subjects the latest `deriveRows` call computed instead of reusing. */
  recomputed: SubjectKey[];
  /** The subjects the latest `deriveRows` call stringified and hashed the inputs of. A settled closed issue whose identity matched is not among them. */
  hashed: SubjectKey[];
}

export function createRowCache(): RowCache {
  return { entries: new Map(), recomputed: [], hashed: [] };
}

/** An issue closed longer than this, with no thread, launch, snooze or retry, reuses its cached row on a cheap identity (`settledKeyOf`). */
const SETTLED_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

/** `JSON.stringify` replacer: a versioned `ThreadFacts` becomes its id and version; any other value, a thread without a version included, is stringified whole. */
function threadKeyReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'object' && value !== null && 'threadId' in value && 'version' in value && typeof value.version === 'string') return [value.threadId, value.version];
  return value;
}

export interface DerivedRows {
  rows: Row[];
  /** The earliest instant after `now` at which a row changes with the clock alone (§5.4), as an ISO time, or null. */
  nextChangeAt: string | null;
  /** Set only by a call with `only` (#2584 P4): the subjects the call derived. `rows` holds the rows of those subjects alone; a scope subject with no row (a closed PR, a green env, a subject no source names) is absent from `rows`. */
  scope?: ReadonlySet<SubjectKey>;
}

/** Some finished assistant message of the thread carries a GOAL line: in its message window, or per the source's scan of all of them. */
export const hasGoalLine = (thread: ThreadFacts): boolean =>
  thread.goalLineSeen === true || thread.messages.some((m) => m.role === 'assistant' && GOAL_LINE.test(m.text));

/**
 * #2095: the PR numbers a thread's assistant messages name. `#12` and `/pull/12` also match inside `#123`, so a number run puts each of its prefixes in the set,
 * which is what `includes(`#${n}`)` matched. A PR number has at most 12 digits; the cap keeps a long digit run in a message from adding a prefix per digit.
 */
export function prNumbersMentioned(thread: Pick<ThreadFacts, 'messages'>): ReadonlySet<string> {
  const found = new Set<string>();
  for (const m of thread.messages) {
    if (m.role !== 'assistant') continue;
    for (const hit of m.text.matchAll(/(?:#|\/pull\/)(\d+)/g)) {
      const digits = hit[1] ?? '';
      for (let n = 1; n <= Math.min(digits.length, 12); n++) found.add(digits.slice(0, n));
    }
  }
  return found;
}

/** #667: the reason on a `blocked` or `needs-input` marker of a story whose thread ended a run with a GOAL line, else undefined. */
function parkedReason(issue: IssueFacts, threads: readonly ThreadFacts[]): string | undefined {
  const marker = issue.marker;
  if (marker === null || (marker.status !== 'blocked' && marker.status !== 'needs-input') || marker.rawStatus === 'needs-review') return undefined;
  const reason = marker.reason?.trim();
  if (reason === undefined || reason === '') return undefined;
  const current = currentThread([...threads]);
  return current !== null && hasGoalLine(current) ? reason : undefined;
}
const STALE_DISPOSITIONS = new Set(['ready', 'blocked']);

/** A string that changes when the disposition changes in a way that should wake a snooze. */
export function fingerprintOf(facts: Facts): string {
  switch (facts.kind) {
    case 'needs-owner':
      return `needs-owner:${facts.need}`;
    case 'blocked':
      return `blocked:${facts.refs.join(',')}`;
    case 'closed':
      return `closed:${facts.how}`;
    case 'held':
      return `held:${facts.why.code}`;
    default:
      return facts.kind;
  }
}

/** Promotion PRs ("🚀 Release v0.22.0 to main") never earn a picker row. */
const RELEASE_PR_TITLE = /\bRelease v\d/i;

/**
 * The identity of a settled closed issue's row, or null when the issue is not settled. `quiet` says no thread, launch, snooze, retry record or restore failure
 * touches the issue, so the row reads the issue and `scope` (budgets, T3 read, environments, repo policy) alone. A closed issue's row reads its state, close
 * reason, marker status, title, url, kind, repo, open-child count and whether it has an epic; `updatedAt` and `closedAt` stand for every other edit. An issue closed
 * inside `SETTLED_AFTER_MS`, or with review items for the owner to accept, is not settled, and neither is one with no close time.
 */
function settledKeyOf(issue: IssueFacts, scope: string, quiet: boolean, nowMs: number): string | null {
  // docketship#4512: a closed story parked with a post-merge question reads the `escalated` record, which the hub writes after the park, so its row is not settled.
  if (!quiet || issue.state !== 'closed' || issue.closedAt === null || issue.reviewItems.length > 0 || (issue.closedAsks?.length ?? 0) > 0) return null;
  if (!(nowMs - Date.parse(issue.closedAt) > SETTLED_AFTER_MS)) return null;
  const openChildren = issue.children.filter((c) => c.state === 'open').length;
  const parts = [scope, issue.key, issue.kind, issue.repo, issue.title, issue.url, issue.stateReason ?? '', issue.marker?.status ?? '', issue.marker?.rawStatus ?? '', issue.createdAt, issue.updatedAt, issue.closedAt, issue.labels.join('\u0001'), String(openChildren), issue.epic === null ? '-' : 'epic'];
  return parts.join('\u0000');
}

function snoozeActive(record: SnoozeRecord | undefined, facts: Facts, now: Date): PresentAnnotations['snoozed'] {
  if (record === undefined) return null;
  if (record.until !== null && Date.parse(record.until) <= now.getTime()) return null;
  if (record.fingerprint !== fingerprintOf(facts)) return null;
  return { until: record.until };
}

/**
 * STL-2: the state name and the deciding row of the story or epic table for the inputs the row was just derived from, for the row log. The disposition itself still comes
 * from the story and epic tables; tests/unit/story-table pins the story table to the oracle in tests/helpers/story-oracle.ts, and tests/unit/epic-table pins the epic table to `epicFacts`. `doneClaim` is set when `deriveRows` applied the done-claimed
 * override, `verifyHold` when an epic read `closeHold` for its Verify state; the epic's merged-PR times do not move a row, so they are not passed.
 */
function decidedOf(issue: IssueFacts, policy: RepoPolicy, now: Date, childClosedAt: readonly string[], doneClaim: DoneClaim | undefined, verifyHold: string | null | undefined): NonNullable<Row['decided']> {
  const claim = doneClaim === undefined ? {} : { doneClaim };
  const { row } =
    issue.kind === 'epic'
      ? evaluateEpic({ issue, policy, progress: { childClosedAt, prMergedAt: [] }, ...claim, ...(verifyHold === undefined ? {} : { closeHold: verifyHold }) }, now)
      : evaluateStory({ issue, policy, ...claim }, now);
  return { by: row.id, state: row.to };
}

function mergeBound(...lists: Array<readonly ThreadFacts[] | undefined>): ThreadFacts[] {
  const seen = new Map<string, ThreadFacts>();
  for (const list of lists) for (const thread of list ?? []) seen.set(thread.threadId, thread);
  return [...seen.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

function stateOf(w: Work, facts: Facts): RowState {
  if (w.kind === 'none') return { kind: 'idle', facts, t3: 'ok' };
  if (w.kind === 'unknown') return { kind: 'idle', facts, t3: 'unknown', t3Why: w.why };
  // docketship#668: a closed issue is Done whatever its last launch record says; the failed record stays in the ledger.
  if (w.kind === 'failed' && facts.kind === 'closed') return { kind: 'idle', facts, t3: 'ok' };
  // docketship#2685: a thread's open question about a closed story asks nothing any more; the hub's `question-on-closed-story` heal dismisses it.
  if (w.kind === 'asking' && facts.kind === 'closed') return { kind: 'idle', facts, t3: 'ok' };
  return { kind: 'busy', work: w, facts };
}

/**
 * With a `cache`, a subject whose inputs hash the same as last call, and whose own timers have not passed, keeps its row
 * (the same object). The result equals an uncached call's.
 *
 * #2584 P4: with `only`, the call derives those subjects, plus the stories each named PR closes (the PR row takes their work), and no other: every other subject is skipped
 * before its inputs are collected or hashed. The rows are exact for the subjects in `DerivedRows.scope`; the cache keeps its other entries as they were.
 *
 * docketship#2908: `boundOf` answers what `bind(t3.threads, ledger).get(subject)` answers, from a binding the caller maintains; without it the call binds every thread.
 * docketship#2941: `lookup` answers the issue, PR, launch and snooze lookups from an index the caller maintains; without it the call builds them from the arrays, one walk each.
 */
export function deriveRows(sources: Sources, now: Date, cache?: RowCache, only?: ReadonlySet<SubjectKey>, boundOf?: BoundOf, lookup?: SourceLookup): DerivedRows {
  const steps = deriveRowsSteps(sources, now, cache, only, boundOf, lookup);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** The threads bound to a subject, newest first (`bind`'s list for it). */
type BoundOf =(subject: SubjectKey) => readonly ThreadFacts[];

/** #546: subjects computed between two yields of `deriveRowsSteps`. */
const DERIVE_SLICE = 100;

/**
 * `deriveRows` as steps: the generator yields after every `DERIVE_SLICE` subjects, and its return value is what `deriveRows` returns. A
 * caller that runs one step, gives the event loop a turn and runs the next keeps each synchronous stretch to a slice of the subjects.
 * The cache and the timers are touched only between a subject's own compute and the next, so a yield never splits one.
 */
function* deriveRowsSteps(sources: Sources, now: Date, cache?: RowCache, only?: ReadonlySet<SubjectKey>, boundOf?: BoundOf, lookupOf?: SourceLookup): Generator<void, DerivedRows, void> {
  const budgets = sources.budgets ?? DEFAULT_BUDGETS;
  const { github, t3, ledger, policy } = sources;
  const lookup = lookupOf ?? createFullLookup(sources);
  // #2584 P4: the subjects this call derives. A PR row takes the work of the stories it closes, and a story row reads whether its PR has a row (§3.3 hidden pass), so a PR that is named, or that closes a named story, joins the scope with every story it closes.
  const scope: Set<SubjectKey> | undefined = only === undefined ? undefined : new Set(only);
  if (only !== undefined && scope !== undefined) {
    // docketship#2941: the PRs `only` names and the PRs that close a story it names, found by lookup, not by a walk over every PR.
    for (const key of only) {
      const named = key.startsWith('pr:') ? lookup.pr(key) : undefined;
      for (const pr of named === undefined ? lookup.prsClosing(key) : [named, ...lookup.prsClosing(key)]) {
        scope.add(pr.key);
        for (const closed of pr.closes) scope.add(closed);
      }
    }
  }
  const nowMs = now.getTime();
  const policyOf = (repo: string): RepoPolicy => policy.repos[repo.toLowerCase()] ?? DEFAULT_REPO_POLICY;

  const allThreads: Pick<ReadonlyMap<string, ThreadFacts>, 'get' | 'has'> = { get: (id) => lookup.thread(id), has: (id) => lookup.thread(id) !== undefined };
  // #896: the remote environments whose read failed, by id; a launch on one of them reads unknown, not failed, once overdue.
  const unreachableEnvironments = new Map((t3.environments ?? []).map((e) => [e.id, e.problem] as const));
  // #1311: the runtime's `foreignThread` test (a remote environment's thread with no launch record here), so a silent ending there reads as missing.
  const foreignThreads: Pick<ReadonlySet<string>, 'has'> = { has: (id) => lookup.thread(id)?.environmentId !== undefined && !lookup.launchedHere(id) };
  const boundAll: Pick<ReadonlyMap<SubjectKey, readonly ThreadFacts[]>, 'get'> = boundOf === undefined ? bind(t3.threads, ledger) : { get: boundOf };
  // A thing cannot be about an issue or PR that did not exist yet. A hub store that holds a retired tracker's threads, launches and records under `repo#N` keeps them from a new issue that reuses the number: anything stamped before the issue's or PR's `createdAt` is not read for its row. A thread in `ledger.adopted` can be one the owner bound by hand, so it stays when it was still open once the issue existed. One that settled before the issue was filed is dropped too: `ledger.adopted` also holds every launched thread (its `thread_subject` row), and a retired tracker's finished threads closed new stories.
  // A PR row is left out: the mirror stores no PR creation time and fills `createdAt` from `updatedAt` (`adapters/picker.ts`), so the instant cannot bound its threads.
  const bornAtOf = (subject: SubjectKey): number => Date.parse(subject.startsWith('pr:') ? '' : (lookup.issue(subject)?.createdAt ?? ''));
  const notBefore = <T>(subject: SubjectKey, list: readonly T[], at: (item: T) => string): T[] => {
    const born = bornAtOf(subject);
    return Number.isNaN(born) ? [...list] : list.filter((item) => !(Date.parse(at(item)) < born));
  };
  const bound: Pick<ReadonlyMap<SubjectKey, readonly ThreadFacts[]>, 'get'> = { get: (subject) => { const all = boundAll.get(subject); return all === undefined ? undefined : notBefore(subject, all, (t) => (ledger.adopted[t.threadId] === subject ? (t.settledAt ?? '') : t.createdAt)); } };
  const launchRecordsOf = (subject: SubjectKey): LaunchRecord[] => notBefore(subject, lookup.launchesOf(subject), (l) => l.createdAt);
  const recordsOfSubject = (subject: SubjectKey): AutomationRecord[] => notBefore(subject, lookup.automationOfThreads([subject]), (r) => r.at);
  // #838: a cleanup launch also counts for every story it covers, so each one reads starting until T3 lists the thread. A launch that failed
  // stays with its own subject only, where Retry and Dismiss act on it (`SourceLookup.launchesOf`).
  // docketship#1694, #2744: a cleanup launch that failed (T3 refused it, or any other error code) ran no work. Its pause over, the row it ran on returns to its record problem, and the next cleanup covers it (the launch no longer counts as the row's work).
  const pausedCleanup = (record: LaunchRecord): number | null => (record.kind === 'cleanup' && record.errorCode !== null ? Date.parse(record.attemptedAt) + CONFIG_FAULT_PAUSE_MS : null);
  // A call over every subject reads every launch record once for the resume instants; a scoped call takes the instants of the records its subjects read.
  const cleanupResumes: number[] = [];
  if (scope === undefined) for (const record of [...ledger.launches, ...(ledger.foreign ?? [])]) {
    const resumeAt = pausedCleanup(record);
    if (resumeAt !== null && nowMs < resumeAt) cleanupResumes.push(resumeAt);
  }
  const launchesOf = (subject: SubjectKey): LaunchRecord[] =>
    launchRecordsOf(subject).filter((record) => {
      const resumeAt = pausedCleanup(record);
      if (resumeAt === null) return true;
      if (nowMs >= resumeAt) return false;
      if (scope !== undefined) timer(resumeAt);
      return true;
    });
  // A row's ending only reads PRs named in its own messages. Do not invalidate every row
  // whenever an unrelated PR changes branch or opens.
  // #2095: one scan of each thread's assistant messages, cached per thread for this derive. `#12` and `/pull/12` also match inside `#123`,
  // so a number run puts each of its prefixes in the set, which is what `includes(`#${n}`)` matched.
  const mentionsOf = new WeakMap<ThreadFacts, ReadonlySet<string>>();
  const mentioned = (thread: ThreadFacts): ReadonlySet<string> => {
    let set = mentionsOf.get(thread);
    if (set === undefined) {
      set = prNumbersMentioned(thread);
      mentionsOf.set(thread, set);
    }
    return set;
  };
  // docketship#2941: the PRs whose number some thread's messages name, by lookup. A mentioned digit run reads as a number only when `String(number)` gives it back (no leading zero).
  const checksRead = (threads: readonly ThreadFacts[]) => {
    const numbers = new Set<number>();
    for (const thread of threads) for (const digits of mentioned(thread)) if (String(Number(digits)) === digits) numbers.add(Number(digits));
    return lookup.prsNumbered(numbers);
  };

  const timers: number[] = [];
  let sink = timers;
  const timer = (ms: number): void => {
    if (Number.isFinite(ms) && ms > nowMs) sink.push(ms);
  };
  for (const ms of cleanupResumes) timer(ms);

  const recomputed: SubjectKey[] = [];
  const hashed: SubjectKey[] = [];
  const seen = new Set<SubjectKey>();
  // What every row reads alike, hashed once per derive instead of inside each row's key.
  const globalHash = hashOf(JSON.stringify([budgets, t3.problem, t3.environments ?? []]));
  const policyHashes = new Map<RepoPolicy, string>();
  const scopeOf = (repoPolicy: RepoPolicy): string => {
    let hash = policyHashes.get(repoPolicy);
    if (hash === undefined) {
      hash = `${globalHash}:${hashOf(JSON.stringify(repoPolicy))}`;
      policyHashes.set(repoPolicy, hash);
    }
    return hash;
  };
  // docketship#2990: a row reads the automation records of its threads, of its subject and of its PR's head sha, by lookup. A scoped pass reads the records its subjects name and no others (2026-11-08: the hub's derive of 2141 rows held a core).
  const automationOf = (threads: readonly ThreadFacts[]): AutomationRecord[] => lookup.automationOfThreads(threads.map((t) => t.threadId));
  /** The threads a row's work reads: its own and the children its subagents point at (`lastActivityAt`). */
  const threadsRead = (threads: readonly ThreadFacts[]): Array<ThreadFacts | undefined> =>
    threads.flatMap((t) => [t, ...t.subagents.map((s) => (s.childThreadId === null ? undefined : allThreads.get(s.childThreadId)))]);

  /** Reuse the subject's cached entry while its inputs hash the same and `now` is before its earliest timer; compute otherwise. */
  const memo = (subject: SubjectKey, inputs: unknown, compute: () => { row: Row | null; busy: RowCacheEntry['busy'] }): RowCacheEntry => {
    seen.add(subject);
    hashed.push(subject);
    // #896: a thread with a version enters the key as its id and version, so a row's key does not stringify message text.
    const hash = `${globalHash}:${hashOf(JSON.stringify(inputs, threadKeyReplacer))}`;
    const hit = cache?.entries.get(subject);
    if (hit !== undefined && hit.hash === hash && nowMs >= hit.at && hit.timers.every((ms) => ms > nowMs)) {
      for (const ms of hit.timers) timers.push(ms);
      return hit;
    }
    const own: number[] = [];
    sink = own;
    const computed = compute();
    sink = timers;
    timers.push(...own);
    recomputed.push(subject);
    const entry: RowCacheEntry = { hash, ...computed, at: nowMs, timers: own, settled: null };
    cache?.entries.set(subject, entry);
    return entry;
  };

  /** A settled closed issue's cached entry, while its identity matches and its own timers have not passed; null otherwise. No input is stringified or hashed. */
  const settledReuse = (subject: SubjectKey, key: string): RowCacheEntry | null => {
    const hit = cache?.entries.get(subject);
    if (hit === undefined || hit.settled !== key || nowMs < hit.at || !hit.timers.every((ms) => ms > nowMs)) return null;
    seen.add(subject);
    for (const ms of hit.timers) timers.push(ms);
    return hit;
  };

  const workFor = (subject: SubjectKey, threads: readonly ThreadFacts[], launches: readonly LaunchRecord[], repoPolicy: RepoPolicy, issue?: IssueFacts): Work =>
    work({ subject, bound: threads, allThreads, launches, automation: automationOf(threads), budgets, policy: repoPolicy, t3Problem: t3.problem, unreachableEnvironments, foreignThreads, now, issue, prOf: lookup.prBrief });

  /** Timers owned by a row's work (§5.4): launch listed, first reply, quiet stall, goal missed. `work()` applies each deadline once `now` reaches it. */
  const workTimers = (w: Work, threads: readonly ThreadFacts[], launches: readonly LaunchRecord[], repoPolicy: RepoPolicy): { goalMissed: boolean } => {
    let goalMissed = false;
    if (w.kind === 'starting') {
      const origin = launches.find((l) => l.threadId === w.launch.threadId);
      if (!w.listed) timer(origin === undefined ? Date.parse(w.since) + budgets.listedMs : listedDeadlineMs(origin, budgets));
      else timer(Date.parse(w.since) + budgets.firstReplyMs);
    }
    if (w.kind === 'working' || w.kind === 'delegating') timer(Date.parse(w.lastActivityAt) + repoPolicy.stallLimitMs);
    if (w.kind === 'ended' && w.ending.kind === 'silent') {
      const silent = allThreads.get(w.thread.threadId);
      if (silent !== undefined) timer(Date.parse(lastActivityAt(silent, allThreads)) + SILENT_LIMIT_MS);
    }
    // A running run or open subagents are still working toward the GOAL line, so the budget applies from the other kinds.
    if (w.kind === 'starting' || w.kind === 'asking' || w.kind === 'ended' || w.kind === 'stalled') {
      const current = currentThread([...threads]);
      const origin = current === null ? undefined : launches.find((l) => l.threadId === current.threadId);
      if (current !== null && origin?.kind === 'start' && !hasGoalLine(current)) {
        const missedAt = Date.parse(current.createdAt) + budgets.goalMissedMs;
        if (nowMs >= missedAt) goalMissed = true;
        else timer(missedAt);
      }
    }
    return { goalMissed };
  };

  /** docketship#4101: one member of a story's attempt group with what the derive read for it: its own launch record, its bound threads and the PR on its branch. */
  type Member = AttemptMember & { threads: readonly ThreadFacts[]; pr: PrSnapshot | undefined };
  /** The story row's view of a group: the Work it shows, the sub-rows, and what `present` derives the group from. Each attempt's Work comes from its own record and threads alone. */
  const groupView = (issue: IssueFacts, startedAt: string, members: readonly Member[], repoPolicy: RepoPolicy): { work: Work; rows: AttemptRow[]; input: AttemptGroupInput } => {
    const works = new Map<string, Work>();
    const prs = new Map<string, AttemptPr>();
    const records = members.map(({ launch, attempt, threads, pr }) => {
      const own = workFor(launch.subjectKey, threads, [launch], repoPolicy, issue);
      workTimers(own, threads, [launch], repoPolicy);
      works.set(launch.threadId, own);
      if (pr !== undefined) prs.set(launch.threadId, attemptPrOf(pr, repoPolicy.checks));
      const settledAt = launch.errorCode !== null ? launch.attemptedAt : own.kind === 'ended' ? (currentThread([...threads])?.updatedAt ?? null) : null;
      // docketship#4103: a thread that is settled, archived or deleted has nothing left to settle; an attempt with no thread has none to settle either.
      const threadSettled = threads.every((t) => t.settledAt !== null || t.archivedAt !== null || t.deletedAt !== null);
      return { index: attempt.index, threadId: launch.threadId, branch: attempt.branch, model: attempt.model, launchFailed: launch.errorCode !== null, settledAt, threadSettled };
    });
    // The group's stored decision: `keptAt` on the kept attempt's launch record (docketship#4103), or `abandoned` on the attempts' records (docketship#4213; a relaunch's new record holds none).
    const keptMember = members.find((m) => m.attempt.keptAt !== undefined);
    const abandoned = members.find((m) => m.attempt.abandoned !== undefined)?.attempt.abandoned;
    const decision = keptMember !== undefined ? { kind: 'kept' as const, index: keptMember.attempt.index, at: keptMember.attempt.keptAt! } : abandoned !== undefined ? { kind: 'abandoned' as const, ...abandoned } : null;
    const input: AttemptGroupInput = { record: { startedAt, attempts: records, decision }, works, prs, now: now.toISOString() };
    const group = deriveGroup(input.record, works, prs, input.now);
    if (group.kind === 'comparing' && !group.overdue) timer(Date.parse(group.deadline) + 1);
    const rows = group.attempts.map((a, i): AttemptRow => {
      const { launch, threads, pr } = members[i]!;
      const stats = pr?.fileStats;
      const diff = stats === undefined ? null : { additions: stats.reduce((n, f) => n + f.additions, 0), deletions: stats.reduce((n, f) => n + f.deletions, 0), files: stats.length };
      return { index: a.index, subject: launch.subjectKey, threadId: a.threadId, branch: a.branch, model: a.model, work: a.work, pr: a.pr?.ref ?? null, diff: a.pr === null ? null : diff, checks: a.pr?.checks ?? null, turns: threads.reduce((n, t) => n + t.runs.length, 0), ...(group.kind === 'kept' && group.keptIndex === a.index ? { kept: true as const } : {}), ...(decision?.kind === 'abandoned' ? { abandoned: true as const } : {}), ...(a.settled ? { settled: true as const } : {}), ...(group.kind === 'comparing' && a.pr !== null ? { keepable: true as const } : {}) };
    });
    return { work: groupWork(group), rows, input };
  };

  const annotationsFor = (facts: Facts, ann: Annotations, subject: SubjectKey, goalMissed: boolean, parked?: string): PresentAnnotations => {
    const snoozed = snoozeActive(lookup.snoozeOf(subject), facts, now);
    // PICKER-62: a snooze is the owner's own deferral, so a snoozed row leaves New.
    return { snoozed, goalMissed, ...(parked === undefined ? {} : { parked }), stale: ann.stale, new: ann.new && snoozed === null, inReviewHidden: false };
  };

  /** docketship#3466: the nudge cap, when the thread this PR row's work names used every nudge it had. */
  const nudgeCapOf = (w: Work, threads: readonly ThreadFacts[]): { nudgeCapSpent?: number } => {
    if (w.kind !== 'ended') return {};
    const threadFacts = allThreads.get(w.thread.threadId);
    if (threadFacts === undefined) return {};
    const own = automationOf(threads).filter((r) => r.threadId === w.thread.threadId);
    return nudgeCountOf(threadFacts, own) >= budgets.nudgeCap ? { nudgeCapSpent: budgets.nudgeCap } : {};
  };

  const staleTimer = (facts: Facts, ann: Annotations, clock: string, limitMs: number): void => {
    if (ann.stale === null && (STALE_DISPOSITIONS.has(facts.kind) || (facts.kind === 'needs-owner' && facts.need === 'answer'))) timer(Date.parse(clock) + limitMs + 1);
  };

  const rows = new Map<SubjectKey, Row>();
  const busyStoryWork = new Map<SubjectKey, BusyStoryWork>();

  let visited = 0;
  // Stories and epics first, so a PR row can take the work of a story it closes.
  for (const issue of lookup.issues(scope)) {
    if (visited > 0 && visited % DERIVE_SLICE === 0) yield;
    visited++;
    const repoPolicy = policyOf(issue.repo);
    const threads = bound.get(issue.key) ?? [];
    const counted = launchesOf(issue.key);
    // docketship#4101: an attempt's launch counts for its story, whose row aggregates the group; the story's own launches are the rest.
    const launches = counted.filter((l) => !isAttemptSubject(l.subjectKey));
    const group = issue.kind === 'story' ? currentGroup(issue.key, counted) : null;
    const members: Member[] = (group?.members ?? []).map((m) => ({ ...m, threads: bound.get(m.launch.subjectKey) ?? [], pr: lookup.openPrOfHead(issue.repo, m.attempt.branch) }));
    const attemptThreads = members.flatMap((m) => m.threads);
    // A long-closed issue nothing else touches keeps its cached row on a cheap identity: its inputs are not collected, stringified or hashed.
    const quiet = threads.length === 0 && counted.length === 0 && lookup.retriesOf(issue.key).length === 0 && lookup.restoreFailureOf(issue.key) === undefined && lookup.snoozeOf(issue.key) === undefined;
    const settledKey = settledKeyOf(issue, scopeOf(repoPolicy), quiet, nowMs);
    const reused = settledKey === null ? null : settledReuse(issue.key, settledKey);
    if (reused !== null) {
      if (reused.busy !== null) busyStoryWork.set(issue.key, reused.busy);
      if (reused.row !== null) rows.set(issue.key, reused.row);
      continue;
    }
    // #1609: computed outside the memo so a cleanup thread that moves flips the row's inputs.
    const restoreFailure = issue.kind === 'story' ? (lookup.restoreFailureOf(issue.key) ?? null) : null;
    const cleanupCovers = issue.kind === 'story' ? cleanupCoversOfSubject(launches, issue.key, (id) => allThreads.get(id)?.updatedAt) : [];
    const closedAts =
      issue.kind === 'epic'
        ? issue.children.flatMap((c) => {
            const child = lookup.issueByRef(c.ref);
            return child?.closedAt != null ? [child.closedAt] : [];
          })
        : [];
    // docketship#4512: a closed story's parked post-merge question, when its merge sha has an `escalated` record; computed outside the memo so the record is one of its inputs.
    const postMergeAsk = closedPostMergeAsk(issue, (subject) => lookup.automationOfThreads([subject]));
    const retryRecords = lookup.retriesOf(issue.key);
    const ownRecords = recordsOfSubject(issue.key);
    // docketship#4861: an open PR that names the story (its closing list, or its `story/` head branch) keeps a settled done claim in review even when the story's own closing list lacks it.
    const namingPrs = issue.kind === 'story' && issue.state === 'open' ? openPrsNamingStory(issue, lookup) : [];
    // docketship#4824: when the repo gained or dropped `verify`, which decides whether a settled claim with no gate record is held.
    const verifyArmed = lookup.automationOfThreads([verifyArmedSubject(issue.repo)]);
    const entry = memo(issue.key, [issue, namingPrs, repoPolicy, verifyArmed, threadsRead(threads), launches, members, threadsRead(attemptThreads), automationOf(attemptThreads), automationOf(threads), ownRecords, retryRecords, restoreFailure, cleanupCovers, lookup.snoozeOf(issue.key), closedAts, checksRead(threads), postMergeAsk], () => {
      let facts: Facts;
      let ann: Annotations;
      let staleClock: string;
      let staleLimit: number;
      let doneClaim: DoneClaim | undefined;
      let verifyHold: string | null | undefined;
      let tableDecision: { id: string; to: StoryStateName } | undefined;
      if (issue.kind === 'epic') {
        const lastActivity = closedAts.length === 0 ? null : closedAts.reduce((a, b) => (a > b ? a : b));
        const decided = epicFacts(issue, repoPolicy, now, lastActivity);
        facts = decided.disposition;
        // The github class closes an epic whose stories are all closed unless a hold keeps it for the owner (`closeHold`, as for a done-claimed story); a hold names itself in the row.
        if (facts.kind === 'needs-owner' && facts.need === 'verify') {
          const hold = closeHold(issue, repoPolicy);
          verifyHold = hold;
          facts = hold === null ? { ...facts, autoClose: true } : { ...facts, detail: `held for ${ownerName()}: ${hold}` };
        }
        ann = decided.annotations;
        staleClock = lastActivity ?? issue.createdAt;
        staleLimit = repoPolicy.epicStaleAfterMs;
      } else {
        // STL-13: the story is decided once, by the table; `decidedOf` reuses its row unless the done-claimed override below changes the facts.
        const evaluated = evaluateStory({ issue, policy: repoPolicy }, now);
        tableDecision = evaluated.row;
        facts = evaluated.disposition;
        // docketship#4512: the closed story still asks its parked post-merge question; the card stays though GitHub reads the issue closed.
        if (facts.kind === 'closed' && postMergeAsk !== null) facts = { kind: 'needs-owner', need: 'answer', detail: postMergeAsk, onClosed: true };
        ann = storyAnnotations(issue, facts, repoPolicy, now);
        staleClock = issue.marker?.confirmedAt ?? issue.createdAt;
        // docketship#5276: an infinite limit sets no stale timer (`timer` drops a non-finite instant).
        staleLimit = issue.labels.includes(STANDING_LABEL) ? Number.POSITIVE_INFINITY : repoPolicy.staleAfterMs;
      }
      const grouped = group === null ? null : groupView(issue, group.startedAt, members, repoPolicy);
      const w = grouped === null ? workFor(issue.key, threads, launches, repoPolicy, issue) : grouped.work;
      // #493: a story still marked active whose last thread settled saying it was done offers Close, not Start.
      // docketship#1688: so does a `ready` story, once no thread or launch (cleanup aside) came after that thread; settle-on-done now settles a done claim on an open story, and a `ready` row would autostart again.
      const doneEligible = facts.kind === 'ready' || (facts.kind === 'needs-owner' && facts.need === 'stopped');
      if ((doneEligible || facts.kind === 'in-review') && w.kind === 'none' && w.last !== undefined) {
        // docketship#1947: only a build thread's done line claims a story done (#838, #1958), so the newest bound thread of a claimant launch kind decides.
        const kindOf = new Map(launches.map((l) => [l.threadId, l.kind]));
        // docketship#4856: the hub closed this story's PR and reopened the story (`story-reopened`); a thread from before then built the closed PR, so its done line claims nothing.
        const reopenedAt = Math.max(0, ...ownRecords.filter((r) => r.rule === STORY_REOPENED_RULE && r.threadId === issue.key).map((r) => Date.parse(r.at)));
        const claimant = threads.filter((t) => claimsStoryDone(kindOf.get(t.threadId), t, issue.number) && !(Date.parse(t.createdAt) < reopenedAt)).sort((x, y) => (x.createdAt === y.createdAt ? 0 : x.createdAt < y.createdAt ? 1 : -1))[0];
        const last = claimant === undefined ? undefined : allThreads.get(claimant.threadId);
        const lastAt = last === undefined ? Number.NaN : Date.parse(last.createdAt);
        const later = facts.kind === 'ready' && launches.some((l) => l.kind !== 'cleanup' && !(Date.parse(l.createdAt) <= lastAt));
        const claimed = last !== undefined && settledClaimsDone(last, issue) ? last : undefined;
        const unverified = claimed?.settledAt == null ? null : verifyCloseHold({ threadId: claimed.threadId, claim: newestAssistantMessage(claimed, false)?.id ?? '-', settledAt: claimed.settledAt, setsVerify: repoPolicy.verify !== undefined, records: automationOf(threads), armed: verifyArmed });
        const verifyFlag = unverified === null ? {} : unverified === VERIFY_NOT_RUN_HOLD ? { verifyNotRun: true as const } : { verifyUnpassed: true as const };
        if (facts.kind === 'in-review') {
          // docketship#4791: the PR's merge closes this story, so no claim is read; the row keeps saying that the settled thread's verify command did not pass, or (docketship#4824) has not run.
          facts = { ...facts, ...verifyFlag };
        } else if (claimed !== undefined && !later && issue.closingPrs.length + namingPrs.length > 0) {
          // docketship#4861: a `wake undelivered` marker reads a story with an open closing PR as ready so it can restart (facts.ts); once its build thread settles done, the PR's merge closes the story.
          // The story table's `claimed-in-review` override row decides the same (packages/core/src/story-rows.ts).
          facts = { kind: 'in-review', prs: [...issue.closingPrs, ...namingPrs], ...verifyFlag };
          tableDecision = { id: 'claimed-in-review', to: 'InReview' };
        } else if (claimed !== undefined && !later) {
          // docketship#1873: with no hold the bridge closes the story itself; a hold keeps the row for the owner and names the reason. docketship#4791: a gate that never passed is a hold, however the thread was settled.
          const hold = unverified ?? closeHold(issue, repoPolicy);
          doneClaim = { idle: true, settledDone: true, launchedLater: false, hold };
          facts = hold === null
            ? { kind: 'needs-owner', need: 'done-claimed', detail: 'the last build thread ended as finished', autoClose: true }
            : { kind: 'needs-owner', need: 'done-claimed', detail: `the last build thread ended as finished; held for ${ownerName()}: ${hold}` };
        }
      }
      // docketship#4089: the repo's verify gate failed twice, or never ran, for the build thread's done claim. The thread stays open, and the row asks the owner with the command and the output tail.
      if (issue.kind === 'story' && repoPolicy.verify !== undefined && w.kind === 'ended' && w.ending.kind === 'claims-done') {
        const failure = verifyFailureOf({ verify: repoPolicy.verify, threadId: w.thread.threadId, records: automationOf(threads) });
        if (failure !== null) facts = { kind: 'needs-owner', need: 'verify-failed', detail: verifyFailureDetail(failure), verify: failure };
      }
      const { goalMissed } = grouped === null ? workTimers(w, threads, launches, repoPolicy) : { goalMissed: false };
      if (facts.kind === 'deferred') timer(deferredEnd(facts.until));
      staleTimer(facts, ann, staleClock, staleLimit);
      if (ann.new) timer(Date.parse(issue.createdAt) + budgets.newMs);
      const state = stateOf(w, facts);
      // #839: only a story's own run is retried; an epic never reads stuck.
      // docketship#1694: a config-fault failure waits out its pause; the row says when the bridge retries. docketship#1935: `pickRetries` reads the same decision, so the row names a skip reason instead when the bridge will not retry it.
      // docketship#4856: a cleanup thread's run is not the story's run, and a Stop request is the owner's choice; neither is relaunched, so neither card waits for a relaunch.
      const cut = state.kind === 'busy' && state.work.kind === 'ended' ? state.work.thread.threadId : null;
      const cutThread = threads.find((t) => t.threadId === cut);
      const cutRun = cutThread === undefined ? null : activeRun(cutThread)?.runId ?? null;
      const stopRequested = cutRun !== null && automationOf(threads).some((r) => r.rule === 'stop-request' && r.threadId === cut && r.key === cutRun && r.status !== 'dropped');
      const onCleanup = cut !== null && launches.some((l) => l.kind === 'cleanup' && l.threadId === cut);
      const notBuild = cutThread !== undefined && !claimsStoryDone(launches.find((l) => l.threadId === cut)?.kind, cutThread, issue.number);
      const read = issue.kind === 'story' ? retryStateOf(retryRecords, issue.key, state, { issue, autostart: repoPolicy.autostart, nowMs, stopRequested, notBuild }) : null;
      const { retry = null, retryAfter = null, retrySkip = null } = read === null || (read.retry === 'due' && (onCleanup || grouped !== null)) ? {} : read;
      if (retryAfter !== null) timer(Date.parse(retryAfter));
      if (read?.retryUntil !== undefined) timer(Date.parse(read.retryUntil));
      const annotations = { ...annotationsFor(facts, ann, issue.key, goalMissed, parkedReason(issue, threads)), ...(retry === null ? {} : { retry }), ...(retryAfter === null ? {} : { retryAfter }), ...(retrySkip === null ? {} : { retrySkip }), ...(restoreFailure === null ? {} : { restoreFailure }), ...(cleanupCovers.length === 0 ? {} : { cleanupCovers, issueUpdatedAt: issue.updatedAt }) };
      if (annotations.snoozed?.until != null) timer(Date.parse(annotations.snoozed.until));
      const openChildren = issue.children.filter((c) => c.state === 'open').length;
      // reqts/parked-answer-pass.md: the `parked-answer` record of this very question (keyed by its fingerprint) says the hub sent it back once.
      const parkedAnswered = facts.kind === 'needs-owner' && facts.need === 'answer' && ownRecords.some((r) => r.rule === 'parked-answer' && r.key === questionFingerprint(facts.detail, repoPolicy.answerRuleVersion ?? ''));
      const progress = progressOf(issue, namingPrs);
      const presentation = present(state, annotations, repoPolicy, { kind: issue.kind, number: issue.number, openChildren, epic: issue.kind === 'story' && issue.epic !== null, url: issue.url, decision: { ...(issue.kind === 'epic' ? { epic: true } : {}), brief: issue.brief ?? null, run: issue.run ?? null, afterMerge: { open: issue.closingPrs.map((pr) => pr.number), merged: issue.mergedPrs ?? [], closed: issue.closedPrs ?? [] }, title: issue.title, draft: { storyTitle: issue.title, ...(issue.askFacts?.outcome ? { storyOutcome: issue.askFacts.outcome } : {}), ...(issue.epic === null || lookup.issue(issue.epic) === undefined ? {} : { epicTitle: lookup.issue(issue.epic)!.title }) }, ...(issue.answered === undefined ? {} : { answeredEntries: issue.answered }), ...(parkedAnswered ? { parkedAnswered } : {}), ...(doneClaim === undefined ? {} : { doneClaim: { hold: doneClaim.hold ?? null, doneWhen: issue.askFacts?.doneWhen ?? [] } }), ...(issue.openOwnerItemTexts === undefined || issue.openOwnerItemTexts.length === 0 ? {} : { ownerItems: issue.openOwnerItemTexts }), ...(progress === undefined ? {} : { progress }), ...briefActivityOf(w, threads, launches, automationOf(threads), (id) => allThreads.get(id)) }, ...(grouped === null ? {} : { attemptGroup: grouped.input }) });
      const row: Row = { ...(grouped === null ? {} : { attempts: grouped.rows }), key: issue.key, kind: issue.kind, repo: issue.repo, title: issue.title, url: issue.url, state, presentation, annotations, hidden: false, decided: tableDecision !== undefined && doneClaim === undefined ? { by: tableDecision.id, state: tableDecision.to } : decidedOf(issue, repoPolicy, now, closedAts, doneClaim, verifyHold) };
      const relaunch = cut !== null && isCutOff(state) && (retry === 'due' || retry === 'retrying') ? { threadId: cut, state: retry } : undefined;
      return { row, busy: w.kind !== 'none' && w.kind !== 'unknown' ? { threads: grouped === null ? threads : attemptThreads, launches, ...(relaunch === undefined ? {} : { relaunch }) } : null };
    });
    entry.settled = settledKey;
    if (entry.busy !== null) busyStoryWork.set(issue.key, entry.busy);
    if (entry.row !== null) rows.set(issue.key, entry.row);
  }

  /** The inputs the verify holds read for one closing story of a PR; null when the story's repo sets no `verify`. */
  const verifyInputOf = (pr: PrSnapshot, key: SubjectKey) => {
    const story = lookup.issue(key);
    if (story === undefined || policyOf(story.repo).verify === undefined) return null;
    const storyThreads = bound.get(key) ?? [];
    const storyLaunches = launchRecordsOf(key);
    const prLaunches = launchRecordsOf(pr.key);
    const ids = [...new Set([...storyThreads, ...(bound.get(pr.key) ?? []), ...storyLaunches, ...prLaunches].map((t) => t.threadId))];
    return { story, pr, storyThreads, storyLaunches, prLaunches, threadOf: (id: string) => allThreads.get(id), records: lookup.automationOfThreads(ids) };
  };
  /** docketship#4844: a build thread of this closing story or of the PR row claimed done in a repo that sets `verify`, and no run has checked the claim. */
  const uncheckedClaimsOf = (pr: PrSnapshot, key: SubjectKey): ThreadFacts[] => {
    const input = verifyInputOf(pr, key);
    return input === null ? [] : uncheckedClaimThreads(input);
  };
  /** docketship#4864: a build thread of this closing story or of the PR row still works. The hold lapses when the thread goes quiet for the stall limit; the derive re-runs then. */
  const workingBuildOf = (pr: PrSnapshot, key: SubjectKey): boolean => {
    const input = verifyInputOf(pr, key);
    if (input === null) return false;
    const until = workingBuildThreadUntil({ ...input, now, stallLimitMs: policyOf(input.story.repo).stallLimitMs });
    if (until === null) return false;
    timer(until);
    return true;
  };

  // PR rows. A PR row also takes the work of any story it closes while that story's row is busy (§3.4 rule 4).
  for (const pr of lookup.prs(scope)) {
    if (visited > 0 && visited % DERIVE_SLICE === 0) yield;
    visited++;
    const repoPolicy = policyOf(pr.repo);
    const closedIssues = pr.closes.flatMap((k) => lookup.issue(k) ?? []);
    const taken = pr.closes.flatMap((k) => busyStoryWork.get(k) ?? []);
    const threads = mergeBound(bound.get(pr.key), ...taken.map((t) => t.threads));
    const launches = [...launchesOf(pr.key), ...taken.flatMap((t) => t.launches)];
    // docketship#1146: the reason a terminal merge refusal recorded against this head sha.
    // docketship#4067: a `heal:merge-cause-cleared` record at this head sha ends the refusals recorded before it; the newest one becomes a line of the card's History.
    const cleared = pr.headSha === null ? [] : recordsOfSubject(pr.key).filter((r) => r.rule === MERGE_CLEARED_RULE && r.key === pr.headSha);
    const clearedAt = cleared.reduce<string | null>((newest, r) => (newest === null || r.at > newest ? r.at : newest), null);
    const refusal = pr.headSha === null ? null : spentMergeRecord(lookup.mergesAt(pr.headSha), pr.headSha, pr.checksAt, clearedAt)?.value ?? null;
    // docketship#3490: the sha and the attempts the hub spent on it, which the needs-review facts carry beside that reason.
    const tries = pr.headSha === null || refusal === null ? 0 : mergeTries(lookup.mergesAt(pr.headSha), pr.headSha, pr.checksAt);
    // docketship#1605: a PR whose base is another open PR's head branch reads the base PR's number, so its Fix waits for that PR to merge.
    const stackedOn = lookup.openBaseOf(pr)?.number ?? null;
    // docketship#3983: the hub's `heal:queue-ejected` record keyed at this head sha; its thread id is the PR row.
    const queueEjected = pr.headSha !== null && recordsOfSubject(pr.key).some((r) => r.rule === 'heal:queue-ejected' && r.threadId === pr.key && r.key === pr.headSha);
    // docketship#4085: the hub's `heal:batch-failed` record keyed at this head sha, written when a bisect blamed the PR; its thread id is the PR row.
    const batchFailed = pr.headSha !== null && recordsOfSubject(pr.key).some((r) => r.rule === 'heal:batch-failed' && r.threadId === pr.key && r.key === pr.headSha);
    // docketship#4101: a PR on an attempt branch is held. Its story's launch records hold the branch.
    const storyNumber = storyNumberOfBranch(pr.headRef);
    const attemptHold = storyNumber === null ? null : attemptHoldOf(pr, launchRecordsOf(storyKeyOf(pr.repo, storyNumber)));
    // docketship#4082: the lane's pause records (`lane:<repo>`, `lane:*`) and the repo's freeze windows decide whether an auto row reads held.
    const laneHold = laneHoldOf(pr.repo, lookup.automationOfThreads([laneSubject(pr.repo), WORKSPACE_LANE]), repoPolicy.mergeFreeze ?? [], now);
    // docketship#4823: a closing story's newest verify gate, over its own threads and this row's. The launch records name a thread T3 no longer lists. Read outside the memo, so a new gate record changes the inputs whether or not the story is busy.
    const unchecked = pr.closes.flatMap((key) => uncheckedClaimsOf(pr, key));
    // docketship#4864: or a build thread still works, which holds the PR until it goes quiet for the stall limit.
    const buildWorks = pr.closes.some((key) => workingBuildOf(pr, key));
    const verifyHold = pr.closes.reduce<string | null>((held, story) => {
      if (held !== null) return held;
      const ids = [story, pr.key].flatMap((subject) => [...(bound.get(subject) ?? []), ...launchRecordsOf(subject)].map((t) => t.threadId));
      return verifyMergeHold(ids, lookup.automationOfThreads(ids));
    }, null) ?? (unchecked.length > 0 || buildWorks ? VERIFY_NOT_RUN_HOLD : null);
    // docketship#4863: every thread with an unchecked claim is settled, archived or deleted, so `due()` plans no run and nothing releases the hold: the row asks the owner.
    const verifyUnreleased = verifyHold === VERIFY_NOT_RUN_HOLD && !buildWorks && noRunComesFor(unchecked);
    // docketship#4856: the PR row's own records, the base head and each closing story's threads decide whether a stuck red card waits on the hub.
    const ownPrRecords = recordsOfSubject(pr.key);
    const baseTip = baseShaOf(pr, github.envs);
    const storyThreads = pr.closes.map((k) => bound.get(k) ?? []);
    const entry = memo(pr.key, [pr, verifyHold, verifyUnreleased, attemptHold, closedIssues, repoPolicy, threadsRead(threads), launches, automationOf(threads), lookup.snoozeOf(pr.key), checksRead(threads), refusal, tries, stackedOn, queueEjected, batchFailed, clearedAt, laneHold, ownPrRecords, baseTip, threadsRead(storyThreads.flat()), taken.map((t) => t.relaunch ?? null)], () => {
      let facts: Facts = prFacts(pr, closedIssues, repoPolicy, now, refusal === null ? null : `merge refused: ${plainRefusal(refusal)}`, stackedOn, refusal === null || pr.headSha === null ? null : { sha: pr.headSha, tries }, queueEjected, laneHold, attemptHold, batchFailed);
      if (facts.kind === 'closed') return { row: null, busy: null };
      // docketship#426: the row re-derives when a draft's whole-day count next changes, which is also when a foreign draft reaches 7 days.
      if (facts.kind === 'draft') {
        const nextDay = draftNextDayAt(pr, now);
        if (nextDay !== null) timer(nextDay);
      }
      const w = withoutDoneReviewAsk(workFor(pr.key, threads, launches, repoPolicy), pr);
      // docketship#4195: a Fix thread's done claim on this row runs the repo's verify command like a story build thread's does; a stopped gate asks the owner with the command and the output tail.
      if (repoPolicy.verify !== undefined && w.kind === 'ended' && w.ending.kind === 'claims-done' && launches.some((l) => l.threadId === w.thread.threadId && l.kind === 'fix')) {
        const failure = verifyFailureOf({ verify: repoPolicy.verify, threadId: w.thread.threadId, records: automationOf(threads) });
        if (failure !== null) facts = { kind: 'needs-owner', need: 'verify-failed', detail: verifyFailureDetail(failure), verify: failure };
      }
      // docketship#4823: the row stays `auto` (nothing else holds it), says why, and the merge lane skips it (`dueCandidates`). It replaces a lane pause's reason, which a resume would clear while this hold stays.
      if (facts.kind === 'auto' && verifyHold !== null) facts = { ...facts, held: `Held: ${verifyHold}`, verifyUnpassed: true, ...(verifyHold === VERIFY_NOT_RUN_HOLD ? { verifyNotRun: true as const } : {}), ...(verifyUnreleased ? { verifyUnreleased: true as const } : {}) };
      const { goalMissed } = workTimers(w, threads, launches, repoPolicy);
      if (facts.kind === 'auto') {
        timer(Date.parse(facts.mergesAt));
        // docketship#4082: the row re-derives when a freeze window opens or closes.
        for (const edge of freezeEdges(repoPolicy.mergeFreeze ?? [], now)) timer(edge);
      }
      const ann: Annotations = { stale: null, new: false };
      const annotations = { ...annotationsFor(facts, ann, pr.key, goalMissed), ...nudgeCapOf(w, threads) };
      if (annotations.snoozed?.until != null) timer(Date.parse(annotations.snoozed.until));
      const state = stateOf(w, facts);
      const presented = present(state, annotations, repoPolicy, { kind: 'pr', closesIssue: pr.closes.length > 0, decision: { brief: pr.brief ?? null, run: pr.run ?? null, title: pr.title, draft: { prTitle: pr.title, ...(typeof pr.body !== 'string' || pr.body.trim() === '' ? {} : { prBody: pr.body }) }, pr: prDecisionInput(pr, repoPolicy.mergeHold.holdPaths, repoPolicy.checks), ...(clearedAt === null ? {} : { history: cleared.filter((r) => r.at === clearedAt).map(refusalHistory) }) } });
      // docketship#4067: a run that failed in an API outage re-tries once on its own (`pickOutageRetries`); its card waits until that retry also fails.
      const outaged = presented.section === 'needs-you' && outageHolds(state, automationOf(threads)) ? { ...leaveNeedsYou(presented, 'Waiting: retrying once after an API outage'), cleared: { kind: 'retried' as const, ref: `#${pr.number}`, text: 'the hub retried the runs that stopped in the API outage' } } : presented;
      // docketship#4856: a PR row showing its story's cut-off thread waits for that story's one relaunch.
      const relaunch = state.kind === 'busy' && state.work.kind === 'ended' ? taken.find((t) => t.relaunch?.threadId === (state.work.kind === 'ended' ? state.work.thread.threadId : null))?.relaunch : undefined;
      const relaunched = outaged.section === 'needs-you' && relaunch !== undefined ? leaveNeedsYou(outaged, `${relaunch.state === 'due' ? 'Relaunching once' : 'Retrying after'}: ${outaged.label}`) : outaged;
      // docketship#4856: an idle red PR the hub still has a step for (a status rerun, the close) waits instead of asking the owner.
      const stuck = relaunched.section === 'needs-you' && state.kind === 'idle' && state.t3 === 'ok' ? stuckPrWaitOf({ pr, facts, closing: closedIssues, threads: [bound.get(pr.key) ?? [], ...storyThreads], policy: repoPolicy, records: ownPrRecords, baseTip, attemptHold, now: nowMs }) : null;
      if (stuck !== null && stuck.until !== null) timer(stuck.until);
      const presentation = stuck === null ? relaunched : leaveNeedsYou(relaunched, `${relaunched.label}; ${stuck.note}`);
      return { row: { key: pr.key, kind: 'pr', repo: pr.repo, title: pr.title, url: pr.url, state, presentation, annotations, hidden: RELEASE_PR_TITLE.test(pr.title) }, busy: null };
    });
    if (entry.row !== null) rows.set(pr.key, entry.row);
  }

  // Env rows exist only while the head is red.
  for (const env of github.envs) {
    if (scope !== undefined && !scope.has(env.key)) continue;
    if (visited > 0 && visited % DERIVE_SLICE === 0) yield;
    visited++;
    const repoPolicy = policyOf(env.repo);
    const threads = bound.get(env.key) ?? [];
    const launches = launchesOf(env.key);
    const entry = memo(env.key, [env, repoPolicy, threadsRead(threads), launches, automationOf(threads), lookup.snoozeOf(env.key), checksRead(threads)], () => {
      const facts = envFacts(env);
      if (facts === null) return { row: null, busy: null };
      const w = workFor(env.key, threads, launches, repoPolicy);
      const { goalMissed } = workTimers(w, threads, launches, repoPolicy);
      const annotations = annotationsFor(facts, { stale: null, new: false }, env.key, goalMissed);
      const state = stateOf(w, facts);
      const presentation = present(state, annotations, repoPolicy, { kind: 'env' });
      return { row: { key: env.key, kind: 'env', repo: env.repo, title: `${env.branch} is red at ${env.sha.slice(0, 7)}`, url: '', state, presentation, annotations, hidden: false }, busy: null };
    });
    if (entry.row !== null) rows.set(env.key, entry.row);
  }

  // docketship#425: a branch row exists while a pushed branch with commits the default branch lacks has no PR. It starts no thread, so it has no work, and it ages out 180 days after its last commit.
  for (const branch of github.branches ?? []) {
    if (scope !== undefined && !scope.has(branch.key)) continue;
    if (visited > 0 && visited % DERIVE_SLICE === 0) yield;
    visited++;
    const repoPolicy = policyOf(branch.repo);
    const entry = memo(branch.key, [branch, repoPolicy], () => {
      const facts = branchFacts(branch, nowMs);
      if (facts === null) return { row: null, busy: null };
      // The row leaves once the last commit is older than the age limit, so the cached copy ends then.
      timer(Date.parse(branch.lastCommitAt) + BRANCH_NO_PR_MAX_AGE_MS + 1);
      const annotations = annotationsFor(facts, { stale: null, new: false }, branch.key, false);
      const state = stateOf({ kind: 'none' }, facts);
      const presentation = present(state, annotations, repoPolicy, { kind: 'branch' });
      return { row: { key: branch.key, kind: 'branch', repo: branch.repo, title: branch.branch, url: branch.url, state, presentation, annotations, hidden: false }, busy: null };
    });
    if (entry.row !== null) rows.set(branch.key, entry.row);
  }

  // A story row in `waiting` whose PR has its own row is hidden (§3.3), unless the story belongs to an epic: the epic group, the
  // `blocked_by` chain and the ladder id read from the story row, and a PR row carries none of them (docketship FRAME-1, FRAME-2).
  for (const row of rows.values()) {
    if (row.kind !== 'story' || row.presentation.section !== 'waiting') continue;
    const facts = row.state.facts;
    if (facts.kind !== 'in-review') continue;
    if (lookup.issue(row.key)?.epic != null) continue;
    const hasOwnRow = lookup.prsClosing(row.key).some((p) => rows.has(p.key));
    // A new object: the cached row stays as computed, since the next call may not hide it.
    if (hasOwnRow) rows.set(row.key, { ...row, hidden: true, annotations: { ...row.annotations, inReviewHidden: true } });
  }

  if (cache !== undefined) {
    // A scoped call saw only its scope; the entries of every other subject stay, and a scope subject no source names goes.
    for (const key of cache.entries.keys()) if (!seen.has(key) && (scope === undefined || scope.has(key))) cache.entries.delete(key);
    cache.recomputed = recomputed;
    cache.hashed = hashed;
  }

  const ordered = [...rows.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const earliest = timers.length === 0 ? null : Math.min(...timers);
  return { rows: ordered, nextChangeAt: earliest === null ? null : new Date(earliest).toISOString(), ...(scope === undefined ? {} : { scope }) };
}

/** docketship#26: a story card's Done-when lines (met when ticked) and its linked PRs by number (open, merged, closed). Undefined for an epic, or a story with neither. */
function progressOf(issue: IssueFacts, namingPrs: IssueFacts['closingPrs']): StoryProgress | undefined {
  if (issue.kind !== 'story') return undefined;
  const doneWhen = (issue.askFacts?.doneWhen ?? []).map(({ tag, text, kind, ticked }) => ({ tag, text, kind, met: ticked === true }));
  const prs: StoryProgress['prs'] = [
    ...[...issue.closingPrs, ...namingPrs].map((p) => ({ number: p.number, state: 'open' as const })),
    ...(issue.mergedPrs ?? []).map((number) => ({ number, state: 'merged' as const })),
    ...(issue.closedPrs ?? []).map((number) => ({ number, state: 'closed' as const })),
  ].sort((a, b) => a.number - b.number);
  return doneWhen.length === 0 && prs.length === 0 ? undefined : { doneWhen, prs };
}

/**
 * docketship#4861: the open PRs that name a story and are missing from its own closing list: a PR whose `closes` names it, or a PR of its repo whose head branch is
 * `story/<N>-slug` or `story/<EPIC>-<N>-slug`. The issue read lists at most five closing PRs and lags a PR that just opened; `close-claimed` holds on the same two
 * signals (`openPrNamingStory`, src/core/automation.ts), so the row reads in-review where the close would wait.
 */
function openPrsNamingStory(issue: IssueFacts, lookup: SourceLookup): IssueFacts['closingPrs'] {
  const found: IssueFacts['closingPrs'] = [];
  const held = (repo: string, number: number): boolean =>
    issue.closingPrs.some((ref) => ref.repo.toLowerCase() === repo.toLowerCase() && ref.number === number) || found.some((ref) => ref.repo.toLowerCase() === repo.toLowerCase() && ref.number === number);
  for (const pr of [...lookup.prsClosing(issue.key), ...lookup.prsOfStoryBranch(issue.repo, issue.number)]) {
    if (pr.repo.toLowerCase() !== issue.repo.toLowerCase() || held(pr.repo, pr.number)) continue;
    found.push({ repo: pr.repo, number: pr.number, url: pr.url });
  }
  return found;
}
