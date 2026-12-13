// docketship#2941: the lookups `deriveRows` makes into the sources, behind one interface. A full derive builds them from the arrays (`createFullLookup`, one walk). The hub's incremental
// derive keeps its own between passes (packages/hub/src/source-lookup.ts), so a pass that derives a few subjects reads those subjects' issues, PRs, launch records and snoozes and no others.
import type { AutomationRecord, IssueFacts, LaunchRecord, PrSnapshot, SnoozeRecord, Sources, SubjectKey, ThreadFacts } from './model.js';
import { storyOfSubject } from './attempt-launch.js';
import { storyNumberOfBranch } from './story-branch.js';
import { staleNoteOf as staleNoteIn } from './heal.js';
import { restoreFailuresOf } from './retry.js';
import { isStackParent } from './facts.js';

/** The fields of a PR a row's work reads (`work()`'s `prs`), and the ones a row's cache key holds. */
export type PrBrief = Pick<PrSnapshot, 'repo' | 'number' | 'headRef' | 'createdAt'>;

export interface SourceLookup {
  /** The story or epic with this subject key. */
  issue(key: SubjectKey): IssueFacts | undefined;
  /** The issue whose `repo#number` in lowercase is `ref`. */
  issueByRef(ref: string): IssueFacts | undefined;
  /** The PR with this subject key. */
  pr(key: SubjectKey): PrSnapshot | undefined;
  /** The PRs whose `closes` names this story or epic, in source order. A PR key answers none. */
  prsClosing(key: SubjectKey): PrSnapshot[];
  /** docketship#4861: the PRs of `repo` (any case) whose head branch names issue `number` (`storyNumberOfBranch`), in source order. */
  prsOfStoryBranch(repo: string, number: number): PrSnapshot[];
  /** The issues in source order; with `scope`, only the ones whose subject key it holds. */
  issues(scope?: ReadonlySet<SubjectKey>): IssueFacts[];
  /** The PRs in source order; with `scope`, only the ones whose subject key it holds. */
  prs(scope?: ReadonlySet<SubjectKey>): PrSnapshot[];
  /** The launch records that count for a subject, own launches first and then other bridges': a record names its own subject, and the subjects it covers when it did not fail. */
  launchesOf(subject: SubjectKey): LaunchRecord[];
  /** The snooze of a subject; the last record wins when two name it. */
  snoozeOf(subject: SubjectKey): SnoozeRecord | undefined;
  /** The first PR whose repo (any case) and number match. */
  prBrief(repo: string, number: number): PrBrief | undefined;
  /** The PRs whose number is in `numbers`, in source order (whatever their repo). */
  prsNumbered(numbers: ReadonlySet<number>): PrBrief[];
  /** docketship#4101: the open PR of `repo` whose head branch is `headRef`: the PR an attempt opened. */
  openPrOfHead(repo: string, headRef: string): PrSnapshot | undefined;
  /** docketship#1605: the open PR of the same repo whose head branch is `pr`'s base. */
  openBaseOf(pr: PrSnapshot): PrSnapshot | undefined;
  /** The thread with this id. */
  thread(threadId: string): ThreadFacts | undefined;
  /** A launch record of this bridge (not another's) names this thread. */
  launchedHere(threadId: string): boolean;
  /** docketship#2990: the automation records whose `threadId` is one of these, in ledger order. */
  automationOfThreads(threadIds: Iterable<string>): AutomationRecord[];
  /** The `retry` records of a subject, in ledger order. */
  retriesOf(subject: SubjectKey): AutomationRecord[];
  /** Why the newest restore of the subject's missing worktree failed; undefined when none did. */
  restoreFailureOf(subject: SubjectKey): string | undefined;
  /** The `auto-merge` records keyed by this PR head sha, in ledger order. */
  mergesAt(headSha: string): AutomationRecord[];
}

const pushTo = <T>(map: Map<string, T[]>, key: string, value: T): void => {
  const held = map.get(key);
  if (held === undefined) map.set(key, [value]);
  else held.push(value);
};

/** Whether two records are one record seen twice: the same command, or without a command id the same rule, thread, key and time. */
const sameRecord = (a: AutomationRecord, b: AutomationRecord): boolean =>
  a.commandId !== undefined || b.commandId !== undefined ? a.commandId === b.commandId : a.rule === b.rule && a.threadId === b.threadId && a.key === b.key && a.at === b.at;

/** Puts a record into a bucket: over the record it is a new copy of, else after the last record that is not newer. */
const admitTo = (bucket: AutomationRecord[], record: AutomationRecord): void => {
  const held = bucket.findIndex((other) => sameRecord(other, record));
  if (held >= 0) {
    bucket[held] = record;
    return;
  }
  const at = Date.parse(record.at);
  let index = bucket.length;
  while (index > 0 && Date.parse(bucket[index - 1]!.at) > at) index--;
  bucket.splice(index, 0, record);
};

/** The rules a Fix scan reads (`scanFixes` in src/launch/autostart.ts, `fixEndings` in src/launch/fix-ending.ts and the no-push retry in src/launch/fix-retry.ts): the index keeps these by PR row, and the other rules' buckets would each hold a record per row. */
const FIX_SCAN_RULES: ReadonlySet<string> = new Set(['fix', 'fix-relaunch', 'review-relaunch', 'fix-deferred', 'fix-exhausted', 'fix-rerun', 'fix-base-retry', 'fix-noop-base', 'fix-escalated']);

/** The subject keys a record's `threadId` can hold (`storyKeyOf`, `epicKeyOf`, `prKeyOf`, `envKeyOf` in src/core/model.ts). A thread id (`dk.`) never matches. */
const SUBJECT_KEY_RE = /^(?:pr|story|epic|env):/;

/**
 * docketship#2990, #3032: a ledger's automation records by thread id, by subject (`retry` and `restore` records), by head sha (`auto-merge` records) and, for the Fix scan's rules, by PR row (the record's thread id). One walk of the list builds it, each
 * bucket in list order. A lookup reads the records of the bucket it asks for. `admit` puts in one record a store change named, by its time among the records of its own buckets, so a new record
 * anywhere in the ledger's order costs the reads of its neighbours and no walk.
 */
export class AutomationIndex {
  private byThread = new Map<string, AutomationRecord[]>();
  private bySubject = new Map<string, AutomationRecord[]>();
  private bySha = new Map<string, AutomationRecord[]>();
  private byFixRow = new Map<string, AutomationRecord[]>();
  /** docketship#4536: the subject-key records (`pr:`, `story:`, `epic:`, `env:`) by their folded thread id, so a lookup that writes the repo in another case finds them. A thread id is case-sensitive, so `ofThreads` never reads this. */
  private bySubjectFold = new Map<string, AutomationRecord[]>();
  /** reqts/reviewer-nudge-72h.md: the `reviewer-nudge` record of each PR subject, so a PR row reads its reminder without touching the subject's other records. */
  private nudges = new Map<string, AutomationRecord>();
  private notes = new Map<string, string | null>();
  /** Each record's place in the list it was built from, and a place past the end for a record admitted since: records of equal time sort by it when `ofThreads` joins buckets. */
  private seq = new WeakMap<AutomationRecord, number>();
  private nextSeq: number;

  constructor(list: readonly AutomationRecord[]) {
    this.nextSeq = list.length;
    list.forEach((record, position) => {
      this.seq.set(record, position);
      pushTo(this.byThread, record.threadId, record);
      if (SUBJECT_KEY_RE.test(record.threadId)) pushTo(this.bySubjectFold, record.threadId.toLowerCase(), record);
      if (FIX_SCAN_RULES.has(record.rule)) pushTo(this.byFixRow, record.threadId, record);
      if (record.rule === 'reviewer-nudge') this.nudges.set(record.threadId, record);
      if (record.key === null) return;
      if (record.rule === 'retry' || record.rule === 'restore') pushTo(this.bySubject, record.key, record);
      else if (record.rule === 'auto-merge') pushTo(this.bySha, record.key, record);
    });
  }

  /** Puts in a record that is new, or a changed copy of one held. Reads the records of its own buckets. */
  admit(record: AutomationRecord): void {
    this.seq.set(record, this.nextSeq++);
    const into = (map: Map<string, AutomationRecord[]>, key: string): void => {
      const held = map.get(key);
      if (held === undefined) map.set(key, [record]);
      else admitTo(held, record);
    };
    into(this.byThread, record.threadId);
    if (SUBJECT_KEY_RE.test(record.threadId)) into(this.bySubjectFold, record.threadId.toLowerCase());
    if (FIX_SCAN_RULES.has(record.rule)) into(this.byFixRow, record.threadId);
    if (record.rule === 'reviewer-nudge') this.nudges.set(record.threadId, record);
    if (record.key !== null) {
      if (record.rule === 'retry' || record.rule === 'restore') into(this.bySubject, record.key);
      else if (record.rule === 'auto-merge') into(this.bySha, record.key);
    }
    this.notes.clear();
  }

  ofThreads(threadIds: Iterable<string>): AutomationRecord[] {
    const ids = [...new Set(threadIds)];
    const buckets = ids.map((id) => this.byThread.get(id) ?? []);
    return this.joinBuckets(buckets);
  }

  /** docketship#4536: the records whose `threadId` is one of these subject keys, any case of the repo in it (a GitHub repo name is case-insensitive). For subject keys only: a thread id is case-sensitive and never matches. */
  ofThreadsAnyCase(threadIds: Iterable<string>): AutomationRecord[] {
    const ids = [...new Set(threadIds)].map((id) => id.toLowerCase());
    const buckets = ids.map((id) => this.bySubjectFold.get(id) ?? []);
    return this.joinBuckets(buckets);
  }

  private joinBuckets(buckets: AutomationRecord[][]): AutomationRecord[] {
    if (buckets.length === 1) return [...buckets[0]!];
    return buckets.flat().sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (this.seq.get(a) ?? 0) - (this.seq.get(b) ?? 0));
  }

  /** reqts/reviewer-nudge-72h.md: when the hub's reminder comment went out on a PR subject, or null when none did or the post failed. */
  reviewerNudgeAt(subject: SubjectKey): string | null {
    const record = this.nudges.get(subject);
    return record === undefined || record.value !== null ? null : record.at;
  }

  retriesOf(subject: SubjectKey): AutomationRecord[] {
    return (this.bySubject.get(subject) ?? []).filter((r) => r.rule === 'retry');
  }

  restoreFailureOf(subject: SubjectKey): string | undefined {
    return restoreFailuresOf(this.bySubject.get(subject) ?? []).get(subject);
  }

  mergesAt(headSha: string): AutomationRecord[] {
    return (this.bySha.get(headSha) ?? []).filter((record) => record.rule === 'auto-merge');
  }

  /** docketship#3052: the Fix scan's records (`FIX_SCAN_RULES`) of one PR row, in ledger order. Read only for a row the scan or a Fix ending asks about. */
  fixRecordsOf(key: SubjectKey): readonly AutomationRecord[] {
    return this.byFixRow.get(key) ?? [];
  }

  /** The note a row shows after a heal marked the subject (`staleNoteOf`), from the records of its thread; held until the next `admit`. */
  staleNoteOf(subject: string): string | null {
    const held = this.notes.get(subject);
    if (held !== undefined) return held;
    const note = staleNoteIn(this.byThread.get(subject) ?? [], subject);
    this.notes.set(subject, note);
    return note;
  }
}

const briefOf = ({ repo, number, headRef, createdAt }: PrSnapshot): PrBrief => ({ repo, number, headRef, createdAt });

/** The subjects a launch record counts for: its own, the story of an attempt's launch (docketship#4101, failed or not), and the ones it covers while it has not failed (#838). */
export const launchSubjects = (record: Pick<LaunchRecord, 'subjectKey' | 'errorCode' | 'covers'>): Set<SubjectKey> => new Set([record.subjectKey, storyOfSubject(record.subjectKey), ...(record.errorCode === null ? (record.covers ?? []) : [])]);

/** The lookups over `sources` as plain maps, built in one walk of each array. */
export function createFullLookup(sources: Sources): SourceLookup {
  const { github, t3, ledger } = sources;
  const issueByKey = new Map(github.issues.map((i) => [i.key, i]));
  const issueByRef = new Map(github.issues.map((i) => [`${i.repo}#${i.number}`.toLowerCase(), i]));
  const prByKey = new Map(github.prs.map((p) => [p.key, p]));
  const closing = new Map<SubjectKey, PrSnapshot[]>();
  for (const pr of github.prs) {
    for (const key of new Set(pr.closes)) {
      const held = closing.get(key);
      if (held === undefined) closing.set(key, [pr]);
      else held.push(pr);
    }
  }
  const byStoryBranch = new Map<string, PrSnapshot[]>();
  for (const pr of github.prs) {
    const number = storyNumberOfBranch(pr.headRef);
    if (number === null) continue;
    const key = `${pr.repo.toLowerCase()}#${number}`;
    const held = byStoryBranch.get(key);
    if (held === undefined) byStoryBranch.set(key, [pr]);
    else held.push(pr);
  }
  const briefs = github.prs.map((p) => [p, briefOf(p)] as const);
  const briefByRepo = new Map<string, PrBrief>();
  for (const [p, brief] of briefs) {
    const key = `${p.repo.toLowerCase()}#${p.number}`;
    if (!briefByRepo.has(key)) briefByRepo.set(key, brief);
  }
  const byHead = new Map<string, PrSnapshot[]>();
  for (const pr of github.prs) {
    const key = `${pr.repo}\u0000${pr.headRef}`;
    const held = byHead.get(key);
    if (held === undefined) byHead.set(key, [pr]);
    else held.push(pr);
  }
  const threads = new Map(t3.threads.map((t) => [t.threadId, t]));
  const launchedHere = new Set(ledger.launches.map((l) => l.threadId));
  const launches = new Map<SubjectKey, LaunchRecord[]>();
  for (const record of [...ledger.launches, ...(ledger.foreign ?? [])]) {
    for (const subject of launchSubjects(record)) launches.set(subject, [...(launches.get(subject) ?? []), record]);
  }
  const snoozes = new Map(ledger.snoozes.map((s) => [s.subjectKey, s]));
  // Built on the first row that asks, so a call that reads no automation record walks none.
  let automation: AutomationIndex | undefined;
  const automationIndex = (): AutomationIndex => (automation ??= new AutomationIndex(ledger.automation));
  return {
    issue: (key) => issueByKey.get(key),
    issueByRef: (ref) => issueByRef.get(ref),
    pr: (key) => prByKey.get(key),
    prsClosing: (key) => closing.get(key) ?? [],
    prsOfStoryBranch: (repo, number) => byStoryBranch.get(`${repo.toLowerCase()}#${number}`) ?? [],
    issues: (scope) => (scope === undefined ? github.issues : github.issues.filter((i) => scope.has(i.key))),
    prs: (scope) => (scope === undefined ? github.prs : github.prs.filter((p) => scope.has(p.key))),
    launchesOf: (subject) => launches.get(subject) ?? [],
    snoozeOf: (subject) => snoozes.get(subject),
    prBrief: (repo, number) => briefByRepo.get(`${repo.toLowerCase()}#${number}`),
    prsNumbered: (numbers) => (numbers.size === 0 ? [] : briefs.filter(([p]) => numbers.has(p.number)).map(([, brief]) => brief)),
    openPrOfHead: (repo, headRef) => byHead.get(`${repo}\u0000${headRef}`)?.[0],
    openBaseOf: (pr) => (byHead.get(`${pr.repo}\u0000${pr.baseRef}`) ?? []).find((p) => p.key !== pr.key && isStackParent(p)),
    thread: (id) => threads.get(id),
    launchedHere: (id) => launchedHere.has(id),
    automationOfThreads: (ids) => automationIndex().ofThreads(ids),
    retriesOf: (subject) => automationIndex().retriesOf(subject),
    restoreFailureOf: (subject) => automationIndex().restoreFailureOf(subject),
    mergesAt: (sha) => automationIndex().mergesAt(sha),
  };
}
