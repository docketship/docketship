// docketship#317: which stalls of the nightly review the hub repairs. Three kinds, each behind its own switch in the review's setting: settle a thread whose subject closed or merged, settle a thread a newer one
// replaced, and start a review on the current head of a PR whose newest review names an older head. A kind that is off lists its cases and sends nothing. One run settles at most `REPAIRS_PER_RUN` threads; the
// rest are left for the next run. Pure: no clock, no I/O. The hub's runner (`packages/hub/src/status-review.ts`) sends each planned repair.
import type { StatusReviewRepairKind, StatusReviewRepairs } from './status-review-setting.js'

/** A run settles at most this many threads. A review start is not a settle and does not count toward it. */
export const REPAIRS_PER_RUN = 25

/** The part of a stall the plan reads. */
export interface RepairableStall {
  kind: string
  subject: string
  threadId?: string
  repair?: 'settle' | 'restart' | 'review'
}

export interface PlannedRepair<S extends RepairableStall = RepairableStall> {
  repair: StatusReviewRepairKind
  stall: S
}

const KIND_OF: Readonly<Record<string, StatusReviewRepairKind>> = {
  'thread-outlives-subject': 'settleFinished',
  'thread-superseded': 'settleReplaced',
  'stale-review': 'restartReview',
}

/** The repair kind of a stall, or null for a stall the hub never repairs on its own (an owner step, an after-merge step, a thread that ended silent). */
export function repairKindOf(stall: RepairableStall): StatusReviewRepairKind | null {
  return KIND_OF[stall.kind] ?? null
}

/** The repairs to send now, and the settles the cap left for the next run. A stall whose kind is off appears in neither list. */
export function planRepairs<S extends RepairableStall>(stalls: readonly S[], repairs: StatusReviewRepairs): { run: PlannedRepair<S>[]; left: PlannedRepair<S>[] } {
  const run: PlannedRepair<S>[] = []
  const left: PlannedRepair<S>[] = []
  let settles = 0
  for (const stall of stalls) {
    const repair = repairKindOf(stall)
    if (repair === null || !repairs[repair]) continue
    if (repair === 'restartReview') {
      run.push({ repair, stall })
      continue
    }
    if (settles < REPAIRS_PER_RUN) {
      settles += 1
      run.push({ repair, stall })
    } else left.push({ repair, stall })
  }
  return { run, left }
}
