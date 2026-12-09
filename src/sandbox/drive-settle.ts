// docketship#2879: what `drive click` returns as its `after` snapshot. A fixed sleep before one read raced the hub under suite load; this polls instead.
// The hub pushes a row event to an open page only when something wakes its live feed (`packages/hub/src/live-events.ts`). In the sandbox the fake T3's new thread wakes nothing,
// so an open page can stay on the old section while a fresh load of the same hub shows the row moved. After `refreshAfter` unchanged polls the wait reloads the page.
import type { DriveSnapshot } from './drive-snapshot.js'

/** Time between reads after a press. */
const POLL_MS = 200
/** Reads after a press before `drive click` returns what it has: 50 x 200 ms, 10 s, for an action whose press changes nothing on the page. */
const MAX_POLLS = 50
/** Unchanged reads (1 s) before the page is reloaded; a reload then follows each further unchanged read. */
const REFRESH_AFTER_POLLS = 5

export interface AfterPress {
  /** Reads the page now. */
  read(): Promise<DriveSnapshot>
  sleep(ms: number): Promise<void>
  /** Reloads the page, so the next read shows what the hub holds now. */
  refresh?(): Promise<void>
  /** The page read just before the press. */
  before: DriveSnapshot
  /** The `data-key` of the pressed row. */
  rowKey: string
  pollMs?: number
  maxPolls?: number
  refreshAfter?: number
}

const entryOf = (snapshot: DriveSnapshot, rowKey: string): string => JSON.stringify(snapshot.rows.find((r) => r.key === rowKey) ?? null)

/**
 * Sleeps, reads the page, and returns the first read where the pressed row's entry (section, state, actions) differs from the `before` read or the row is gone.
 * After `maxPolls` reads with no change it returns the last read, so a press with no visible effect still ends.
 */
export async function readAfterPress({ read, sleep, refresh, before, rowKey, pollMs = POLL_MS, maxPolls = MAX_POLLS, refreshAfter = REFRESH_AFTER_POLLS }: AfterPress): Promise<DriveSnapshot> {
  const unchanged = entryOf(before, rowKey)
  let latest = before
  for (let poll = 1; poll <= maxPolls; poll++) {
    await sleep(pollMs)
    latest = await read()
    if (entryOf(latest, rowKey) !== unchanged) return latest
    if (refresh !== undefined && poll >= refreshAfter) await refresh()
  }
  return latest
}
