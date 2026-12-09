// docketship#2340 (reqts/thread-replay.md, story 6): per-step statistics over the hub's event journal. One row per journal kind (`rule.nudge`, `delivery.message`, `launch.start`, ...) with the
// event count, median and p90 duration, failure rate, refused rate, loop rate and the thread ids behind each figure, so the steps with the worst results sort first.
import { Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { Journal, JournalEvent } from './journal.ts'

/** Outcomes that count as a failure: a failed, lost or dropped attempt, and a run that was rolled back. */
const FAILURE_OUTCOMES: ReadonlySet<string> = new Set(['failed', 'lost', 'dropped', 'rolled_back'])
/** A refusal is a 409 from a click on a row that does not offer the action (docketship#4255). It has its own rate and does not count as a failure. */
const REFUSED_OUTCOME = 'refused'
/** A thread loops on a kind when the kind fired on it more than this many times (docketship#2338's definition). */
const LOOP_FIRINGS = 2
/** Steps whose repeats on one thread are a loop. Other steps (`t3.message`, `verb.*`) repeat as normal traffic and report no loop rate. */
const LOOP_STEPS: ReadonlySet<string> = new Set(['rule', 'delivery'])

interface StatRow {
  kind: string
  /** The first segment of `kind`: `rule`, `delivery`, `launch`, `verb`, `t3` or `budget`. */
  step: string
  /** The rest of `kind`: the rule name for `rule.*` and `delivery.*`, the verb for `launch.*` and `verb.*`. */
  name: string
  count: number
  medianMs: number
  p90Ms: number
  /** Failures (not refusals) divided by count, from 0 to 1. */
  failureRate: number
  /** Refused events divided by count, from 0 to 1. */
  refusedRate: number
  /** Threads that looped on this kind divided by threads that saw it; null for a step with no loop rate. */
  loopRate: number | null
  threadIds: string[]
  failedThreadIds: string[]
  refusedThreadIds: string[]
  loopThreadIds: string[]
  /** The subject (`owner/repo#N`) each thread's events carry, for the threads that have one other than their own id. */
  subjects: Record<string, string>
  /** The newest failures (not refusals), newest first, up to `RECENT_FAILURES`. */
  recentFailures: StatFailure[]
}

interface StatFailure {
  at: string
  threadId: string
  subject: string
  outcome: string
  /** The `error` or else the `reason` the event's output carries; null when the journal kept neither. */
  message: string | null
}

/** Failures listed per step. */
const RECENT_FAILURES = 5

export interface ReplayStats {
  since: string | null
  rows: StatRow[]
}

const median = (sorted: number[]): number => {
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
}

/** Nearest-rank percentile of an ascending list. */
const percentile = (sorted: number[], p: number): number => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!

const failureMessage = (event: JournalEvent): string | null => {
  for (const key of ['error', 'reason']) {
    const value = event.output[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return null
}

const rowOf = (kind: string, events: JournalEvent[]): StatRow => {
  const dot = kind.indexOf('.')
  const step = dot === -1 ? kind : kind.slice(0, dot)
  const durations = events.map((event) => event.durationMs).sort((a, b) => a - b)
  const firingsByThread = new Map<string, number>()
  const failed = new Set<string>()
  const refused = new Set<string>()
  let failures = 0
  let refusals = 0
  const subjects: Record<string, string> = {}
  const failureEvents: JournalEvent[] = []
  for (const event of events) {
    firingsByThread.set(event.threadId, (firingsByThread.get(event.threadId) ?? 0) + 1)
    if (event.subject !== event.threadId) subjects[event.threadId] = event.subject
    if (FAILURE_OUTCOMES.has(event.outcome)) {
      failures += 1
      failed.add(event.threadId)
      failureEvents.push(event)
    } else if (event.outcome === REFUSED_OUTCOME) {
      refusals += 1
      refused.add(event.threadId)
    }
  }
  const threadIds = [...firingsByThread.keys()].sort()
  const counted = LOOP_STEPS.has(step)
  const loopThreadIds = counted ? threadIds.filter((id) => firingsByThread.get(id)! > LOOP_FIRINGS) : []
  return {
    kind,
    step,
    name: dot === -1 ? '' : kind.slice(dot + 1),
    count: events.length,
    medianMs: median(durations),
    p90Ms: percentile(durations, 0.9),
    failureRate: failures / events.length,
    refusedRate: refusals / events.length,
    loopRate: counted ? loopThreadIds.length / threadIds.length : null,
    threadIds,
    failedThreadIds: [...failed].sort(),
    refusedThreadIds: [...refused].sort(),
    loopThreadIds,
    subjects,
    recentFailures: failureEvents
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
      .slice(0, RECENT_FAILURES)
      .map((event) => ({ at: event.at, threadId: event.threadId, subject: event.subject, outcome: event.outcome, message: failureMessage(event) })),
  }
}

/** The statistics of `events`, worst failure rate first, then most events, then kind. */
function replayStats(events: readonly JournalEvent[], since: string | null): ReplayStats {
  const byKind = new Map<string, JournalEvent[]>()
  for (const event of events) {
    const group = byKind.get(event.kind)
    if (group === undefined) byKind.set(event.kind, [event])
    else group.push(event)
  }
  const rows = [...byKind].map(([kind, group]) => rowOf(kind, group))
  rows.sort((a, b) => b.failureRate - a.failureRate || b.count - a.count || (a.kind < b.kind ? -1 : 1))
  return { since, rows }
}

/** `GET /api/replay/stats?since=<ISO>`. A hub started without a journal answers 503. */
export class ReplayStatsService {
  constructor(private readonly journal: Pick<Journal, 'readSince'> | undefined) {}

  async find(params: Params): Promise<ReplayStats> {
    if (this.journal === undefined) throw new Unavailable('This hub keeps no event journal')
    const since = (params.query as { since?: string } | undefined)?.since ?? null
    return replayStats(await this.journal.readSince(since), since)
  }
}
