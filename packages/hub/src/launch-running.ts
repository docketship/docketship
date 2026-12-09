// docketship#2776: the running-thread count a launch press admits against. The hub keeps the count with its held rows (one pass when the rows are computed), so a press reads a number and looks up
// the row of each launch still in flight by key. Nothing here lists every row, which a press cost on each launch before.
import { runningThreadCount } from '../../../src/launch/start-queue.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'

/** How long a launch that answered counts as running while the rows do not show its thread. */
export const LAUNCH_VISIBLE_MS = 120_000

/** What a launch press reads of the held rows: the maintained running-thread count and one row by key. */
export interface RunningView {
  /** The threads the held rows hold a run slot with; one thread counts once however many rows share it. */
  runningThreads(): Promise<number>
  /** One held row by key, or undefined when the rows hold none. */
  rowOf(key: string): Promise<PageRow | undefined>
}

/**
 * Launches by row key. `claims` counts presses behind the slot or launching; `doneAt` is set once a launch answered, and the entry then counts as a running thread until the rows show the
 * row busy, or `LAUNCH_VISIBLE_MS` passes (a thread T3 never lists must not hold a slot for good).
 */
export interface LaunchingEntry {
  claims: number
  doneAt: number | null
  /**
   * docketship#5333: the threads a press admitted under the slot is launching now, after it gave the slot back. They count as running whether or not the rows show them, so a press admitted
   * meanwhile sees them in its count: the launch no longer holds the slot, and two presses cannot both pass the cap.
   */
  inFlight?: number
}

/**
 * Running threads the held rows show, plus launches that answered and whose thread the rows do not show yet; `waiting` adds the presses still behind the slot (the advisory count before it).
 * An entry whose launch the rows now show, or whose window passed, leaves `launching`.
 */
export async function runningNow(input: { view: RunningView; launching: Map<string, LaunchingEntry>; key: string; waiting: boolean; now: number }): Promise<number> {
  const { view, launching, key, waiting, now } = input
  const running = await view.runningThreads()
  let ahead = 0
  for (const [claim, entry] of launching) {
    const row = await view.rowOf(claim)
    if (entry.claims === 0 && entry.doneAt !== null && ((row !== undefined && row.state.kind === 'busy') || now - entry.doneAt > LAUNCH_VISIBLE_MS)) {
      launching.delete(claim)
      continue
    }
    if (claim === key) continue
    if ((entry.inFlight ?? 0) > 0) {
      ahead += entry.inFlight ?? 0
      continue
    }
    if (entry.doneAt === null && !waiting) continue
    if (row === undefined || runningThreadCount([row]) === 0) ahead += 1
  }
  return running + ahead
}
