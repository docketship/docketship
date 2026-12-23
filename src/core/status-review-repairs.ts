// docketship#317: which stalls of the nightly review the hub repairs: settle a thread whose subject closed or merged, settle a thread a newer one replaced, start a review on the current head of a PR whose
// newest review names an older head, and retry a launch that failed. One run settles at most `REPAIRS_PER_RUN` threads and retries at most `RETRIES_PER_RUN` launches; the rest are left for the next run.
// Pure: no clock, no I/O. The hub's runner (`packages/hub/src/status-review.ts`) sends each planned repair.
import type { StatusReviewRepairKind } from './status-review-setting.js'

/** A run settles at most this many threads. A review start is not a settle and does not count toward it. */
export const REPAIRS_PER_RUN = 25

/** A run retries at most this many failed launches, so one night's failures do not all start at once. */
export const RETRIES_PER_RUN = 10

/** The part of a stall the plan reads. */
export interface RepairableStall {
  kind: string
  subject: string
  threadId?: string
  repair?: 'settle' | 'restart' | 'review' | 'retry'
}

export interface PlannedRepair<S extends RepairableStall = RepairableStall> {
  repair: StatusReviewRepairKind
  stall: S
}

const KIND_OF: Readonly<Record<string, StatusReviewRepairKind>> = {
  'thread-outlives-subject': 'settleFinished',
  'thread-superseded': 'settleReplaced',
  'stale-review': 'restartReview',
  'start-failed': 'retryStart',
}

/** The repair kind of a stall, or null for a stall the hub never repairs on its own (an owner step, an after-merge step, a thread that ended silent). */
export function repairKindOf(stall: RepairableStall): StatusReviewRepairKind | null {
  return KIND_OF[stall.kind] ?? null
}

/** The most repairs of a kind one run sends; the two settle kinds share one count, and a review start has none. */
const capOf = (repair: StatusReviewRepairKind): { group: 'settle' | 'retry'; max: number } | null =>
  repair === 'restartReview' ? null : repair === 'retryStart' ? { group: 'retry', max: RETRIES_PER_RUN } : { group: 'settle', max: REPAIRS_PER_RUN }

/** The repairs to send now, and the ones a cap left for the next run. */
export function planRepairs<S extends RepairableStall>(stalls: readonly S[]): { run: PlannedRepair<S>[]; left: PlannedRepair<S>[] } {
  const run: PlannedRepair<S>[] = []
  const left: PlannedRepair<S>[] = []
  const sent = { settle: 0, retry: 0 }
  for (const stall of stalls) {
    const repair = repairKindOf(stall)
    if (repair === null) continue
    const cap = capOf(repair)
    if (cap !== null && sent[cap.group] >= cap.max) {
      left.push({ repair, stall })
      continue
    }
    if (cap !== null) sent[cap.group] += 1
    run.push({ repair, stall })
  }
  return { run, left }
}
