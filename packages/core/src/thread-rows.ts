// The T3 thread machine as one ordered row list (docs/architecture/state-machines.md section 4; src/core/work.ts `work`, `currentWork` and `classifyEnding`).
// A subject's thread state is `Work`: what its launches and bound T3 threads are doing now. Same shape as story-rows.ts: threadState walks the rows in order and the
// first match wins; a row's `when` returns the Work it declares, or null. Ruling 16: a typed `docketship_report` classifies a finished run first; the prose parsers
// (`WAITING ON` lines, the settle banner, a trailing question) are the fallback behind it. The Mermaid diagram renders from these same rows.
// Pure: no I/O, `now` is an argument, and the only import from src/ is types. The src/ helpers the rows read are private copies in thread-copies.ts.
import type {
  AutomationRecord, Budgets, Ending, IssueFacts, LaunchKind, LaunchRecord, PrSnapshot, RepoPolicy, RunFacts, SourceProblem, SubjectKey, ThreadFacts, Wait, Work,
} from '../../../src/core/model.ts'
import type { MessageSteps } from '../../../src/core/message-steps.ts'
import type { TriggerKind } from './story-rows.ts'
import {
  SETTLE_NOW, EXIT_DONE, lastParagraph, messageSteps, parseWait, type WaitingOn,
  activeRun, configBlockOf, currentThread, internalStepOf, isConfigFault, iso, lastActivityAt, listedDeadlineMs, ms, newestAssistantMessage, newestFirst, newestLaunch, nudgeCount, nudgeDropped,
  NO_STORIES_HEADING,
  openSubagents, parkedDecision, quotaOf, resumedSince, SILENT_LIMIT_MS, unseenSinceReply,
} from './thread-copies.ts'

export const THREAD_STATES = [
  'Unknown', 'LaunchFailed', 'Launching', 'Asking', 'StalledFirstReply', 'Starting', 'StalledQuiet', 'Working', 'Delegating',
  'QuestionCancelled', 'WorktreeMissing', 'ErroredQuota', 'Errored', 'ReportedDone', 'ReportedWaiting', 'Waiting', 'ClaimsDone',
  'Question', 'Parked', 'Missing', 'Silent', 'None',
] as const

export type ThreadStateName = (typeof THREAD_STATES)[number]

/** Everything `work` reads except the clock: the subject's bound threads, launches, the nudge ledger, budgets, policy and the story issue's parked bullets, labels and typed report. */
export interface ThreadFactsInput {
  subject: SubjectKey;
  /** Bound threads, newest first. */
  bound: readonly ThreadFacts[];
  allThreads: ReadonlyMap<string, ThreadFacts>;
  /** This subject's launch records. */
  launches: readonly LaunchRecord[];
  automation: readonly AutomationRecord[];
  budgets: Budgets;
  policy: RepoPolicy;
  t3Problem: SourceProblem | null;
  /** The remote environments whose read failed, by id (#896). */
  unreachableEnvironments?: ReadonlyMap<string, SourceProblem>;
  /** Threads on a remote environment this bridge did not launch; the runtime never nudges them (#1311). */
  foreignThreads?: ReadonlySet<string>;
  /** The story issue the subject is, when it is one. The typed report (#1075), `## Parked` bullets and labels (#751) and the epic's children are read from it. */
  issue?: Pick<IssueFacts, 'parked' | 'labels'> & Partial<Pick<IssueFacts, 'kind' | 'epicChildren' | 'children' | 'report' | 'parkedAnswered'>> | null;
  prs?: readonly Pick<PrSnapshot, 'repo' | 'number' | 'headRef'>[];
}

interface RowBase {
  /** Stable name; the diagram and the tests refer to it. */
  id: string;
  trigger: TriggerKind;
  /** The event that usually makes the guard true, in the architecture doc's words. */
  event: string;
  /** The condition on the facts, as the diagram edge label. No colon, semicolon, quote or brace: Mermaid reads them. */
  guard: string;
  /** The state the row declares; the Work `when` returns is the one `threadStateName` maps to it. */
  to: ThreadStateName;
}

export interface ThreadRow extends RowBase {
  when: (facts: ThreadFactsInput, now: Date) => Work | null;
}

// --- reads shared by several rows ---

type Ended = Extract<Work, { kind: 'ended' }>

const FAILED_RUN: ReadonlySet<string> = new Set(['failed', 'interrupted', 'cancelled', 'rolled_back'])

/** The current thread and its active run when the run is past its first reply (not before it): the starting point of every `ended` row. */
interface Settled { thread: ThreadFacts; run: RunFacts }

const newerFailedLaunch = (launch: LaunchRecord, f: ThreadFactsInput): boolean => launch.errorCode !== null && launch.dismissedAt === null && f.bound.every((t) => ms(launch.createdAt) > ms(t.createdAt))

/** A launch record T3 has not listed yet and that neither failed nor was dismissed (rule 2). */
function unlistedLaunch(f: ThreadFactsInput): LaunchRecord | null {
  const launch = newestLaunch(f.launches)
  return launch !== null && launch.errorCode === null && launch.dismissedAt === null && !f.allThreads.has(launch.threadId) ? launch : null
}

const hasAssistantMessage = (thread: ThreadFacts): boolean => newestAssistantMessage(thread, true) !== null

/** True before the first reply: no run, or a run still preparing, queued or starting, or running with no assistant message yet. */
function beforeReply(thread: ThreadFacts): boolean {
  const run = activeRun(thread)
  return run === null || run.status === 'preparing' || run.status === 'queued' || run.status === 'starting' || (run.status === 'running' && !hasAssistantMessage(thread))
}

function quiet(thread: ThreadFacts, f: ThreadFactsInput, now: Date): Work | null {
  const last = lastActivityAt(thread, f.allThreads)
  return thread.lastGoodAt === undefined && now.getTime() - ms(last) >= f.policy.stallLimitMs ? { kind: 'stalled', thread: { threadId: thread.threadId }, why: 'quiet', since: last } : null
}

/** The current thread with its active run, when the run is not before its first reply. */
function pastReply(f: ThreadFactsInput): Settled | null {
  const thread = currentThread(f.bound)
  if (thread === null || thread.openUserInput !== null || beforeReply(thread)) return null
  const run = activeRun(thread)
  return run === null ? null : { thread, run }
}

const finished = (run: RunFacts): boolean => run.status === 'completed' || run.status === 'waiting'

function endedWork(s: Settled, ending: Ending): Ended {
  // docketship#58: a wait carries the time of the thread's last word, so the card can tell a wait that predates a hub fix.
  const endedAt = ending.kind === 'waiting-on' ? (newestAssistantMessage(s.thread, false)?.createdAt ?? (s.thread.updatedAt || s.thread.createdAt)) : null
  return { kind: 'ended', thread: { threadId: s.thread.threadId }, ending, draining: s.run.status === 'waiting', ...(endedAt === null ? {} : { endedAt }), ...(unseenSinceReply(s.thread) ? { unseen: true as const } : {}) }
}

/** The ended rows read a thread past its first reply with no open subagent holding it and no failed environment read. */
function endable(f: ThreadFactsInput): Settled | null {
  const s = pastReply(f)
  if (s === null || s.run.status === 'running') return null
  if (finished(s.run) && openSubagents(s.thread).length > 0) return null
  if (s.thread.lastGoodAt !== undefined) return null
  // docketship#308: the owner answered every `## Parked` bullet in the issue body, so a thread whose last line still waits on the owner is stale: the body outranks that line, and no ended row reads it.
  if (f.issue?.parkedAnswered === true && proseWait(f, s.thread)?.wait.kind === 'james') return null
  return s
}

/** A run that did not finish: its ending is `errored` (or `worktree-missing`), whatever the text says. */
const failedRun = (s: Settled): boolean => FAILED_RUN.has(s.run.status)

const assistantText = (thread: ThreadFacts): string => newestAssistantMessage(thread, false)?.text ?? ''

const repoOf = (f: ThreadFactsInput): string => f.subject.slice(f.subject.indexOf(':') + 1, f.subject.lastIndexOf('#'))

/** docketship#24: the `steps` of a waiting-on ending: the fenced commands, paths and links of the message body; empty when it holds none. */
const stepsOf = (text: string): { steps?: MessageSteps } => { const steps = messageSteps(text); return steps === null ? {} : { steps } }

function proseWait(f: ThreadFactsInput, thread: ThreadFacts): WaitingOn | null {
  return parseWait(assistantText(thread), thread, { repo: repoOf(f), ...(f.prs === undefined ? {} : { prs: f.prs }) })
}

/** The problem an epic's `WAITING ON #children` line has, or null when the wait holds: only an epic waits on children, and its sub-issues must be read and filed. A missing ## Stories heading is not a problem here (docketship#1941, #4615). */
function childrenProblem(f: ThreadFactsInput): string | null {
  const issue = f.issue
  const problems = issue?.epicChildren?.problems.filter((problem) => problem !== NO_STORIES_HEADING)
  return issue?.kind !== 'epic' ? 'only an epic can wait on children' : problems?.[0] ?? (issue.epicChildren === undefined ? 'sub-issues not read' : issue.children?.length ? null : 'no children filed')
}

const worktreeMissing = (thread: ThreadFacts): Ending | null => {
  const gone = thread.missingWorktree
  return gone == null ? null : { kind: 'worktree-missing', path: gone.path, branch: thread.branch, checkedOutAt: gone.checkedOutAt, ...(gone.repoDir == null ? {} : { repoDir: gone.repoDir }) }
}

/** No nudge is coming: the cap is spent, one was dropped, the thread is never nudged, or (docketship#314) it has been quiet past `SILENT_LIMIT_MS`. */
function nudgesOver(f: ThreadFactsInput, thread: ThreadFacts, now: Date): boolean {
  return nudgeCount(thread, f.automation) >= f.budgets.nudgeCap || nudgeDropped(thread, f.automation) || f.foreignThreads?.has(thread.threadId) === true
    || now.getTime() - ms(lastActivityAt(thread, f.allThreads)) >= SILENT_LIMIT_MS
}

/** #1705: a launch failure newer than every bound thread outranks a stuck ending (errored, not quota; or missing), unless T3 lists the launch's own thread or the failure is a config fault. */
function superseded(f: ThreadFactsInput): boolean {
  const launch = newestLaunch(f.launches)
  return launch !== null && launch.errorCode !== null && !isConfigFault(launch.errorCode) && !f.allThreads.has(launch.threadId) && newerFailedLaunch(launch, f)
}

const failedLaunch = (f: ThreadFactsInput): LaunchRecord | null => {
  const launch = newestLaunch(f.launches)
  return launch !== null && launch.errorCode !== null && newerFailedLaunch(launch, f) ? launch : null
}

const launchRef = (launch: LaunchRecord): { threadId: string; kind: LaunchKind } => ({ threadId: launch.threadId, kind: launch.kind })

function erroredEnding(s: Settled): Ending {
  const quota = s.run.error == null ? null : quotaOf(s.run.error, new Date(s.run.requestedAt))
  const text = s.run.error?.trim()
  const error = text === undefined || text === '' ? {} : { error: text }
  const status = s.run.status
  if (status !== 'failed' && status !== 'interrupted' && status !== 'cancelled' && status !== 'rolled_back') throw new Error(`run ${status} did not fail`)
  return quota === null ? { kind: 'errored', status, ...error } : { kind: 'errored', status, reason: 'quota', lane: quota.lane, resetAt: quota.resetAt, ...error }
}

const failedRunQuota = (s: Settled): boolean => s.run.error != null && quotaOf(s.run.error, new Date(s.run.requestedAt)) !== null

/** The rows in evaluation order; the first whose `when` returns a Work decides. */
export const THREAD_ROWS: readonly ThreadRow[] = [
  {
    id: 't3-problem', trigger: 't3', to: 'Unknown',
    event: 'T3 cannot be read',
    guard: 'the T3 read has a problem',
    when: (f) => (f.t3Problem === null ? null : { kind: 'unknown', why: f.t3Problem }),
  },
  {
    id: 'launch-env-unreachable', trigger: 'tick', to: 'Unknown',
    event: 'The listing deadline of an unlisted launch passes while its environment is unreachable',
    guard: 'a launch T3 has not listed is past its deadline and its environment read failed',
    when: (f, now) => {
      const launch = unlistedLaunch(f)
      if (launch === null || now.getTime() < listedDeadlineMs(launch, f.budgets)) return null
      const problem = launch.environmentId === undefined ? undefined : f.unreachableEnvironments?.get(launch.environmentId)
      return problem === undefined ? null : { kind: 'unknown', why: problem }
    },
  },
  {
    id: 'launch-not-listed', trigger: 'tick', to: 'LaunchFailed',
    event: 'T3 does not list the launched thread by its deadline',
    guard: 'a launch T3 has not listed is past its deadline',
    when: (f, now) => {
      const launch = unlistedLaunch(f)
      if (launch === null) return null
      const deadline = listedDeadlineMs(launch, f.budgets)
      return now.getTime() >= deadline ? { kind: 'failed', launch: launchRef(launch), why: 'not-listed', at: iso(deadline) } : null
    },
  },
  {
    id: 'launch-unlisted', trigger: 'op', to: 'Launching',
    event: 'A launch record is written and launchThread is sent',
    guard: 'a launch T3 has not listed is within its deadline',
    when: (f) => {
      const launch = unlistedLaunch(f)
      return launch === null ? null : { kind: 'starting', launch: launchRef(launch), listed: false, step: launch.step, since: launch.attemptedAt }
    },
  },
  {
    id: 'asking', trigger: 't3', to: 'Asking',
    event: 'The current thread opens a user_input request',
    guard: 'the current thread has an open user input request',
    when: (f) => {
      const thread = currentThread(f.bound)
      return thread === null || thread.openUserInput === null ? null : { kind: 'asking', thread: { threadId: thread.threadId }, question: thread.openUserInput, ...(thread.openQuestions === undefined ? {} : { questions: thread.openQuestions }) }
    },
  },
  {
    id: 'stalled-first-reply', trigger: 'tick', to: 'StalledFirstReply',
    event: 'The first-reply budget passes with no assistant message',
    guard: 'before the first reply and the first reply budget has passed',
    when: (f, now) => {
      const thread = currentThread(f.bound)
      if (thread === null || thread.openUserInput !== null || !beforeReply(thread)) return null
      const run = activeRun(thread)
      // #639: a running run with no assistant message yet is alive while its timeline items keep arriving; the budget counts from the newest one.
      const itemAt = run?.status === 'running' && thread.latestItemAt ? thread.latestItemAt : null
      const since = itemAt !== null && ms(itemAt) > ms(thread.createdAt) ? itemAt : thread.createdAt
      return thread.lastGoodAt === undefined && now.getTime() - ms(since) >= f.budgets.firstReplyMs ? { kind: 'stalled', thread: { threadId: thread.threadId }, why: 'no-first-reply', since } : null
    },
  },
  {
    id: 'starting', trigger: 't3', to: 'Starting',
    event: 'T3 lists the thread and its run has not replied yet',
    guard: 'before the first reply and within the first reply budget',
    when: (f) => {
      const thread = currentThread(f.bound)
      if (thread === null || thread.openUserInput !== null || !beforeReply(thread)) return null
      const run = activeRun(thread)
      const itemAt = run?.status === 'running' && thread.latestItemAt ? thread.latestItemAt : null
      const since = itemAt !== null && ms(itemAt) > ms(thread.createdAt) ? itemAt : thread.createdAt
      const record = f.launches.find((l) => l.threadId === thread.threadId)
      return { kind: 'starting', launch: { threadId: thread.threadId, kind: record?.kind ?? 'start' }, listed: true, since }
    },
  },
  {
    id: 'stalled-quiet-running', trigger: 'tick', to: 'StalledQuiet',
    event: 'A running run goes quiet for the stall limit',
    guard: 'the run is running and quiet for the stall limit',
    when: (f, now) => {
      const s = pastReply(f)
      return s === null || s.run.status !== 'running' ? null : quiet(s.thread, f, now)
    },
  },
  {
    id: 'working', trigger: 't3', to: 'Working',
    event: 'The run is running and its thread shows activity',
    guard: 'the run is running',
    when: (f) => {
      const s = pastReply(f)
      return s === null || s.run.status !== 'running' ? null : { kind: 'working', thread: { threadId: s.thread.threadId }, lastActivityAt: lastActivityAt(s.thread, f.allThreads) }
    },
  },
  {
    id: 'stalled-quiet-delegating', trigger: 'tick', to: 'StalledQuiet',
    event: 'A thread waiting on subagents goes quiet for the stall limit',
    guard: 'the run finished with an open subagent and the thread is quiet for the stall limit',
    when: (f, now) => {
      const s = pastReply(f)
      return s === null || !finished(s.run) || openSubagents(s.thread).length === 0 ? null : quiet(s.thread, f, now)
    },
  },
  {
    id: 'delegating', trigger: 't3', to: 'Delegating',
    event: 'The run finishes while a subagent is open',
    guard: 'the run finished with an open subagent',
    when: (f) => {
      const s = pastReply(f)
      if (s === null || !finished(s.run)) return null
      const open = openSubagents(s.thread)
      return open.length === 0 ? null : { kind: 'delegating', thread: { threadId: s.thread.threadId }, children: open.length, lastActivityAt: lastActivityAt(s.thread, f.allThreads) }
    },
  },
  {
    id: 'environment-unread', trigger: 'sweep', to: 'Unknown',
    event: 'The remote environment that holds the thread fails its read',
    guard: 'the thread sits on an environment whose read failed',
    when: (f) => {
      const s = pastReply(f)
      if (s === null || s.run.status === 'running' || (finished(s.run) && openSubagents(s.thread).length > 0) || s.thread.lastGoodAt === undefined) return null
      return { kind: 'unknown', why: (s.thread.environmentId === undefined ? undefined : f.unreachableEnvironments?.get(s.thread.environmentId)) ?? { kind: 'network' } }
    },
  },
  {
    id: 'ended-question-cancelled', trigger: 'ending', to: 'QuestionCancelled',
    event: 'T3 cancels a question the owner has not answered',
    guard: 'the newest user input question was cancelled and nothing followed it',
    when: (f) => {
      const s = endable(f)
      const cancelled = s?.thread.cancelledUserInput
      return s === null || cancelled == null || resumedSince(s.thread, cancelled) ? null : endedWork(s, { kind: 'question-cancelled', text: cancelled.text })
    },
  },
  {
    id: 'ended-worktree-missing-failed', trigger: 'ending', to: 'WorktreeMissing',
    event: 'A run fails or stops after its worktree directory is gone',
    guard: 'the run failed or stopped and the worktree directory is gone',
    when: (f) => {
      const s = endable(f)
      const ending = s === null ? null : worktreeMissing(s.thread)
      return s === null || ending === null || !failedRun(s) ? null : endedWork(s, ending)
    },
  },
  {
    id: 'ended-errored-quota', trigger: 'ending', to: 'ErroredQuota',
    event: 'A run fails on a provider quota error',
    guard: 'the run failed or stopped and its error is a provider quota error',
    when: (f) => {
      const s = endable(f)
      if (s === null || !failedRun(s) || !failedRunQuota(s)) return null
      return endedWork(s, erroredEnding(s))
    },
  },
  {
    id: 'ended-errored', trigger: 'ending', to: 'Errored',
    event: 'A run fails, is interrupted, cancelled or rolled back',
    guard: 'the run failed or stopped and no newer launch failure replaces it',
    when: (f) => {
      const s = endable(f)
      if (s === null || !failedRun(s) || superseded(f)) return null
      return endedWork(s, erroredEnding(s))
    },
  },
  {
    id: 'ended-report-done', trigger: 'ending', to: 'ReportedDone',
    event: 'The thread ends with a typed docketship_report settled',
    guard: 'a typed report says settled',
    when: (f) => {
      const s = endable(f)
      return s === null || failedRun(s) || f.issue?.report?.state !== 'settled' ? null : endedWork(s, { kind: 'claims-done', source: 'report' })
    },
  },
  {
    id: 'ended-report-waiting', trigger: 'ending', to: 'ReportedWaiting',
    event: 'The thread ends with a typed docketship_report waiting',
    guard: 'a typed report says waiting',
    when: (f) => {
      const s = endable(f)
      const report = f.issue?.report
      if (s === null || failedRun(s) || report == null) return null
      const waitsOn = report.waitsOn?.trim() ?? ''
      const ref = report.ref?.trim() ?? ''
      const wait: Wait = waitsOn !== '' ? { kind: 'person', login: waitsOn } : ref !== '' ? { kind: 'merge', ref, trigger: 'close' } : { kind: 'james' }
      return endedWork(s, { kind: 'waiting-on', pr: null, text: (report.text ?? '').trim(), wait, ...stepsOf(assistantText(s.thread)), source: 'report' })
    },
  },
  {
    id: 'ended-children-wait-problem', trigger: 'ending', to: 'Question',
    event: 'A thread ends WAITING ON #children and the epic cannot wait on children',
    guard: 'the last WAITING ON line names children and the issue is not an epic with filed children',
    when: (f) => {
      const s = endable(f)
      if (s === null || failedRun(s) || f.issue?.report != null) return null
      const wait = proseWait(f, s.thread)
      const problem = wait?.wait.kind === 'children' ? childrenProblem(f) : null
      return problem === null ? null : endedWork(s, { kind: 'question', text: problem })
    },
  },
  {
    id: 'ended-waiting', trigger: 'ending', to: 'Waiting',
    event: 'The thread ends with a typed WAITING ON line',
    guard: 'the last WAITING ON line has a known kind',
    when: (f) => {
      const s = endable(f)
      if (s === null || failedRun(s) || f.issue?.report != null) return null
      const wait = proseWait(f, s.thread)
      return wait === null ? null : endedWork(s, { ...wait, ...stepsOf(assistantText(s.thread)), source: 'prose' })
    },
  },
  {
    id: 'ended-claims-done', trigger: 'ending', to: 'ClaimsDone',
    event: 'The thread ends with the settle banner or EXIT: done',
    guard: 'the message has a YOU CAN SETTLE line or EXIT done',
    when: (f) => {
      const s = endable(f)
      if (s === null || failedRun(s) || f.issue?.report != null) return null
      const text = assistantText(s.thread)
      return SETTLE_NOW.test(text) || EXIT_DONE.test(text) ? endedWork(s, { kind: 'claims-done', source: 'prose' }) : null
    },
  },
  {
    id: 'ended-question', trigger: 'ending', to: 'Question',
    event: 'The thread ends with a question',
    guard: 'the message ends in a question mark or a user input request is open',
    when: (f) => {
      const s = endable(f)
      if (s === null || failedRun(s) || f.issue?.report != null) return null
      const text = assistantText(s.thread)
      return text.trim().endsWith('?') ? endedWork(s, { kind: 'question', text: lastParagraph(text) }) : null
    },
  },
  {
    id: 'ended-parked', trigger: 'ending', to: 'Parked',
    event: 'The story has a parked question and the label needs-decision',
    guard: 'the story has a Parked bullet and the needs decision label',
    when: (f) => {
      const s = endable(f)
      if (s === null || failedRun(s) || f.issue?.report != null) return null
      const parked = parkedDecision(f.issue)
      return parked === undefined ? null : endedWork(s, { kind: 'question', text: parked, parked: true })
    },
  },
  {
    id: 'ended-worktree-missing-idle', trigger: 'ending', to: 'WorktreeMissing',
    event: 'A thread goes idle after its worktree directory is gone',
    guard: 'the run finished and the worktree directory is gone',
    when: (f) => {
      const s = endable(f)
      const ending = s === null ? null : worktreeMissing(s.thread)
      return s === null || ending === null || failedRun(s) ? null : endedWork(s, ending)
    },
  },
  {
    id: 'ended-missing', trigger: 'ending', to: 'Missing',
    event: 'The nudge cap is reached with no ending',
    guard: 'no ending and the nudge cap is reached, the nudge was dropped or the thread has been quiet for two hours',
    when: (f, now) => {
      const s = endable(f)
      if (s === null || failedRun(s) || !nudgesOver(f, s.thread, now) || superseded(f)) return null
      return endedWork(s, { kind: 'missing' })
    },
  },
  {
    id: 'ended-silent', trigger: 'tick', to: 'Silent',
    event: 'The thread ends with no ending and nudges remain',
    guard: 'no ending and nudges remain',
    when: (f, now) => {
      const s = endable(f)
      if (s === null || failedRun(s) || nudgesOver(f, s.thread, now)) return null
      return endedWork(s, { kind: 'silent' })
    },
  },
  {
    id: 'launch-failed-config-blocked', trigger: 'op', to: 'LaunchFailed',
    event: 'T3 refuses a launch because a provider instance is disabled',
    guard: 'the newest launch failed as config blocked and is newer than every thread',
    when: (f) => {
      const launch = failedLaunch(f)
      if (launch === null || launch.errorCode !== 'config-blocked') return null
      const blocked = configBlockOf(launch.errorText)
      return { kind: 'failed', launch: launchRef(launch), why: 'config-blocked', at: launch.attemptedAt, ...(blocked === null ? {} : { blocked }) }
    },
  },
  {
    id: 'launch-failed-internal', trigger: 'op', to: 'LaunchFailed',
    event: 'A launch step throws an exception',
    guard: 'the newest launch failed with an internal error and is newer than every thread',
    when: (f) => {
      const launch = failedLaunch(f)
      if (launch === null || launch.errorCode !== 'internal') return null
      const step = internalStepOf(launch.errorText)
      return { kind: 'failed', launch: launchRef(launch), why: 'internal', at: launch.attemptedAt, ...(step === null ? {} : { step }) }
    },
  },
  {
    id: 'launch-failed', trigger: 'op', to: 'LaunchFailed',
    event: 'A launch records an error code',
    guard: 'the newest launch has an error code and is newer than every thread',
    when: (f) => {
      const launch = failedLaunch(f)
      return launch === null || launch.errorCode === null ? null : { kind: 'failed', launch: launchRef(launch), why: launch.errorCode, at: launch.attemptedAt }
    },
  },
  {
    id: 'none', trigger: 'tick', to: 'None',
    event: 'No earlier row matches',
    guard: 'no earlier row matched',
    when: (f) => {
      const last = newestFirst(f.bound)[0]
      return last ? { kind: 'none', last: { threadId: last.threadId } } : { kind: 'none' }
    },
  },
]
