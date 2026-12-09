// docketship#5469: the one selector Home's Needs you card and the Needs page both read, so total, bucket counts and "over a week" cannot drift apart.
// Pure; no I/O.
import type { AttentionRow } from './attention.js'
import { dedupeNeeds } from './needs-dedupe.js'
import { reviewQueue, type NeedsBucket } from './needs-matrix.js'

/** The owner's queue as the review order draws it: one card per question, `fix` rows last. */
type NeedsQueue = ReturnType<typeof reviewQueue>

interface NeedsCounts {
  /** Cards that wait on the owner: every queue item but `fix` (automation's). */
  total: number
  /** Cards that wait on the owner, per bucket. They sum to `total`. */
  buckets: Record<NeedsBucket, number>
  doNow: number
  /** Cards the owner can act on (every bucket but Not yours) that are 7 days old or older. */
  overWeek: number
  notYours: number
  /** `fix` cards: red PRs and red environments the hub already runs a Fix on. */
  fixes: number
}

const DAY_MS = 86_400_000
const WEEK_DAYS = 7

/** How many days old a row is, from its last update or its filing; 0 when it carries neither. */
function ageDaysOf(row: AttentionRow, nowMs: number): number {
  const age = (nowMs - Date.parse(row.updatedAt ?? row.filedAt ?? '')) / DAY_MS
  return Number.isFinite(age) ? age : 0
}

/** The counts of a queue. A `fix` card is counted only in `fixes`. */
export function needsCounts(queue: ReadonlyArray<{ row: AttentionRow; bucket: NeedsBucket }>, nowMs: number): NeedsCounts {
  const buckets: Record<NeedsBucket, number> = { now: 0, quick: 0, deep: 0, 'hands-on': 0, others: 0 }
  let fixes = 0
  let overWeek = 0
  for (const q of queue) {
    if (q.row.presentation.need === 'fix') { fixes += 1; continue }
    buckets[q.bucket] += 1
    if (q.bucket !== 'others' && ageDaysOf(q.row, nowMs) >= WEEK_DAYS) overWeek += 1
  }
  const total = Object.values(buckets).reduce((sum, n) => sum + n, 0)
  return { total, buckets, doNow: buckets.now, overWeek, notYours: buckets.others, fixes }
}

/**
 * The review queue of `rows` (one card per question) and its counts. Home and Needs both call this.
 * `hide` drops rows after the fold, so a hidden card takes its folded twins with it and the total never counts a card the queue lacks.
 */
export function needsSelect(rows: readonly AttentionRow[], blocks: Readonly<Record<string, number>>, nowMs: number, hide?: (row: AttentionRow) => boolean): { queue: NeedsQueue; counts: NeedsCounts } {
  const queue = reviewQueue(dedupeNeeds(rows).filter((row) => hide === undefined || !hide(row)), blocks)
  return { queue, counts: needsCounts(queue, nowMs) }
}
