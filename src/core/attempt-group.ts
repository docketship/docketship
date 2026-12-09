// reqts/parallel-attempts.md, "State machine": an attempt group is one story started as N attempts on different models.
// `deriveGroup` turns the group's launch records, each attempt thread's Work and each attempt PR's facts into running, comparing, kept or abandoned.
// `groupPresentation` gives the story row its section, label and actions for each state. Pure: no clock, no I/O, no store writes.
import { readyChecks } from './checks.js'
import type { Action, AttemptRow, CheckTiers, Checks, Presentation, PrSnapshot, Work } from './model.js'

/** A group in `comparing` is overdue three days after it entered the state; the row offers no automatic pick. */
export const COMPARE_DAYS = 3
const DAY_MS = 86_400_000

/** One attempt's launch record. `settledAt`: the instant the hub saw this attempt's thread end or its PR checks settle; null while it has not. */
export interface AttemptRecord {
  index: number;
  threadId: string;
  branch: string;
  model: string;
  launchFailed: boolean;
  settledAt: string | null;
  /** docketship#4103: false while the attempt's thread is still live (not settled, archived or deleted). Absent reads true: a thread that is gone has nothing to settle. */
  threadSettled?: boolean;
}

/** The group's durable record: the owner's decision, when one was made, and the launch records. */
export interface GroupRecord {
  startedAt: string;
  attempts: AttemptRecord[];
  decision: { kind: 'kept'; index: number; at: string } | { kind: 'abandoned'; reason: 'owner' | 'budget'; at: string } | null;
}

/** The PR an attempt opened, as the hub reads it. */
export interface AttemptPr {
  ref: string;
  state: 'open' | 'closed' | 'merged';
  checks: Checks;
}

/** docketship#4563: the PR an attempt opened, with the checks its head reads under the repo's `checks` tiers (the whole rollup for a repo with no `checks.ready`). */
export function attemptPrOf(pr: Pick<PrSnapshot, 'repo' | 'number' | 'checks' | 'checkContexts'>, tiers: CheckTiers | undefined): AttemptPr {
  return { ref: `${pr.repo}#${pr.number}`, state: 'open', checks: readyChecks(pr, tiers) };
}

interface Attempt {
  index: number;
  threadId: string;
  branch: string;
  model: string;
  work: Work;
  pr: AttemptPr | null;
  /** docketship#4103: the attempt's thread has ended its life in T3 (settled, archived or deleted), or it has none. */
  settled: boolean;
}

export type AttemptGroup =
  | { kind: 'running'; attempts: Attempt[]; startedAt: string }
  | { kind: 'comparing'; attempts: Attempt[]; since: string; deadline: string; overdue: boolean }
  | { kind: 'kept'; attempts: Attempt[]; keptIndex: number; at: string }
  | { kind: 'abandoned'; attempts: Attempt[]; at: string; reason: 'owner' | 'budget' | 'all-failed' };

/** docketship#4217: an attempt thread whose run ended on a question for the owner, or on a wait on the owner. The thread has stopped; the owner's answer restarts it. */
function endedOnOwner(work: Work): boolean {
  return work.kind === 'ended' && (work.ending.kind === 'question' || (work.ending.kind === 'waiting-on' && work.ending.wait.kind === 'james'))
}

/** An attempt is done when its launch failed, its thread has no live run, or its open PR's checks have settled. An attempt that ended on a question to the owner is not done (#4217). */
function isDone(launchFailed: boolean, attempt: { work: Work; pr: Pick<AttemptPr, 'state' | 'checks'> | null }): boolean {
  if (launchFailed) return true
  if (attempt.pr !== null && attempt.pr.state === 'open' && (attempt.pr.checks === 'success' || attempt.pr.checks === 'failure')) return true // tiered: attemptPrOf reads the checks through readyChecks
  if (endedOnOwner(attempt.work)) return false
  return attempt.work.kind === 'ended' || attempt.work.kind === 'failed' || attempt.work.kind === 'none'
}

/**
 * The lowest-numbered attempt of a running group that asks the owner, with the question text; null when none does. An attempt asks when its thread holds an open question (`asking`,
 * docketship#4210) or its run ended on a question or a wait on the owner (docketship#4217).
 */
function askingAttempt(attempts: readonly Attempt[]): { attempt: Attempt; text: string } | null {
  for (const attempt of [...attempts].sort((a, b) => a.index - b.index)) {
    const { work } = attempt
    if (work.kind === 'asking') return { attempt, text: work.question }
    if (work.kind !== 'ended' || !endedOnOwner(work)) continue
    const { ending } = work
    return { attempt, text: ending.kind === 'question' || ending.kind === 'waiting-on' ? ending.text : '' }
  }
  return null
}

/**
 * `works` and `prs` are keyed by each attempt's thread id. A thread with no entry reads `none`, and an attempt with no PR entry has no PR.
 * A thread whose Work is `unknown` or `stalled` is not done, so the group stays running until the hub reads it.
 */
export function deriveGroup(
  record: GroupRecord,
  works: ReadonlyMap<string, Work>,
  prs: ReadonlyMap<string, AttemptPr>,
  now: string,
): AttemptGroup {
  const attempts: Attempt[] = record.attempts.map((a) => ({
    index: a.index, threadId: a.threadId, branch: a.branch, model: a.model, work: works.get(a.threadId) ?? { kind: 'none' }, pr: prs.get(a.threadId) ?? null, settled: a.threadSettled !== false,
  }))
  const { decision } = record
  if (decision?.kind === 'kept') return { kind: 'kept', attempts, keptIndex: decision.index, at: decision.at }
  if (decision?.kind === 'abandoned') return { kind: 'abandoned', attempts, at: decision.at, reason: decision.reason }

  const done = record.attempts.every((a, i) => isDone(a.launchFailed, attempts[i]!))
  if (!done) return { kind: 'running', attempts, startedAt: record.startedAt }
  if (!attempts.some((a) => a.pr?.state === 'open')) return { kind: 'abandoned', attempts, at: latestSettled(record), reason: 'all-failed' }

  const since = latestSettled(record)
  const deadline = new Date(Date.parse(since) + COMPARE_DAYS * DAY_MS).toISOString()
  return { kind: 'comparing', attempts, since, deadline, overdue: Date.parse(now) > Date.parse(deadline) }
}

/**
 * docketship#4213: whether a story row's attempt sub-rows read a `running` group, for a caller that holds the row and has no `GroupRecord`. A row's `pr` is the attempt's open PR.
 * The caller rules out a stored `abandoned`, which the sub-rows do not show.
 */
export function attemptRowsRunning(rows: readonly AttemptRow[], launchFailed: (threadId: string) => boolean): boolean {
  if (rows.some((a) => a.kept === true)) return false
  return !rows.every((a) => isDone(launchFailed(a.threadId), { work: a.work, pr: a.pr === null || a.checks === null ? null : { state: 'open', checks: a.checks } }))
}

/**
 * docketship#4724: the decision a group's sub-rows carry from its stored record: `kept` on the attempt the owner kept, `abandoned` on every attempt when a budget stop stored it (docketship#4213).
 * A group that only derives `abandoned` (`all-failed`, every attempt ended with no PR) has no stored decision and reads null: its attempts may still relaunch.
 */
export function storedDecisionOf(rows: readonly AttemptRow[]): 'kept' | 'abandoned' | null {
  if (rows.some((a) => a.kept === true)) return 'kept'
  return rows.some((a) => a.abandoned === true) ? 'abandoned' : null
}

/** The newest `settledAt` among the attempts; the group's start when none carries one. */
function latestSettled(record: GroupRecord): string {
  const times = record.attempts.flatMap((a) => (a.settledAt === null ? [] : [a.settledAt]))
  return times.length === 0 ? record.startedAt : times.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a))
}

/** What a row's presentation derives its group from: the same four arguments `deriveGroup` takes. */
export interface AttemptGroupInput {
  record: GroupRecord;
  works: ReadonlyMap<string, Work>;
  prs: ReadonlyMap<string, AttemptPr>;
  now: string;
}

/** docketship#4666: the asking attempt of a running group (its index, thread, Work and question text) and the group's attempt count; null for any other group or when no attempt asks. */
export function groupAsking(input: AttemptGroupInput): { index: number; threadId: string; work: Work; text: string; n: number } | null {
  const group = deriveGroup(input.record, input.works, input.prs, input.now)
  if (group.kind !== 'running') return null
  const asking = askingAttempt(group.attempts)
  return asking === null ? null : { index: asking.attempt.index, threadId: asking.attempt.threadId, work: asking.attempt.work, text: asking.text, n: group.attempts.length }
}

const act = (op: Action['op'], extra: Pick<Action, 'confirm'> = {}): Action => ({ op, ...extra })

/**
 * The story row's presentation for a group, derived from its inputs (reqts/parallel-attempts.md, "Effect on the story row's existing states").
 * `base` is the row's presentation without the group: `kept` returns it unchanged, and `abandoned` keeps its section and actions under a new label.
 * Abandon all arrives with its own story; until then a comparing row offers Open issue. Keep this one (#4103) is a verb with an index, which the compare table sends; the row lists it only as the Retry of a settle.
 */
export function groupPresentation(input: AttemptGroupInput, base: Presentation): Presentation {
  const group = deriveGroup(input.record, input.works, input.prs, input.now)
  const n = group.attempts.length
  switch (group.kind) {
    case 'running': {
      const asking = askingAttempt(group.attempts)
      if (asking !== null) {
        const { attempt, text } = asking
        const label = text === '' ? `Attempt ${attempt.index} asks` : `Attempt ${attempt.index} asks: ${text}`
        return { section: 'needs-you', need: 'answer', primary: 'reply', label, replyTo: { threadId: attempt.threadId, index: attempt.index }, actions: [act('open'), act('reply'), act('stop', { confirm: `Stop all ${n} attempts?` })] }
      }
      return { section: 'running', primary: 'open-issue', label: `${n} attempts running`, actions: [act('stop', { confirm: `Stop all ${n} attempts?` }), act('open-issue')] }
    }
    case 'comparing':
      return { section: 'needs-you', need: 'review', primary: 'open-issue', label: group.overdue ? `Compare ${n} attempts (overdue)` : `Compare ${n} attempts`, actions: [act('open-issue')] }
    case 'kept': {
      // docketship#4103: the other attempts' threads are settled after the PRs close. A settle T3 rejected leaves its thread live, and a PR GitHub refused to close stays open; the row says so with a Retry that does the remainder again.
      const pending = group.attempts.filter((a) => a.index !== group.keptIndex && (!a.settled || a.pr !== null)).map((a) => a.index)
      if (pending.length === 0) return base
      const label = pending.length === 1 ? `settling attempt ${pending[0]}` : `settling attempts ${pending.join(', ')}`
      return { ...base, label, actions: [act('keep-attempt'), ...base.actions.filter((a) => a.op !== 'keep-attempt')] }
    }
    case 'abandoned':
      return { ...base, label: 'Attempts abandoned' }
  }
}
