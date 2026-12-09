// docketship#1412, #1475: the shared-store followers (prefs, ledger, start queue, GitHub mirror, thread state) read a change log and reload in full when a
// read fails or the log was trimmed past their cursor. They share these waits, the backoff loop and the trim check; each follower passes its own load and its own warning.
import { compareCursors, LOG_FROM_START, type ChangeLog } from './state-store.js'

/** How long one `readAfter` blocks on the change log. */
export const BLOCK_MS = 5000
/** First wait before a reload after a failed read. */
export const RELOAD_DELAY_MS = 2000
/** The wait never doubles past this. */
const RELOAD_MAX_DELAY_MS = 30_000

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref()
  })

interface ReloadOptions {
  /** First wait before an attempt; doubles after each failure up to `RELOAD_MAX_DELAY_MS`. */
  delayMs: number
  stopped(): boolean
  /** Reloads the follower's state and tells its listeners; a throw counts as a failure. */
  attempt(): Promise<void>
  /** Called after each failed attempt with its error and the wait before the next one. */
  onFailure(err: unknown, retryInMs: number): void
  /** The wait between attempts; a follower whose `stop()` must end the wait at once passes its own. Default: an unref'd timer. */
  sleep?(ms: number): Promise<void>
}

/** Waits `delayMs`, then runs `attempt`, doubling the wait after each failure, until an attempt succeeds or the follower stops. */
export async function reloadWithBackoff({ delayMs, stopped, attempt, onFailure, sleep: wait = sleep }: ReloadOptions): Promise<void> {
  let delay = delayMs
  while (!stopped()) {
    await wait(delay)
    if (stopped()) return
    try {
      await attempt()
      return
    } catch (err) {
      delay = Math.min(delay * 2, RELOAD_MAX_DELAY_MS)
      onFailure(err, delay)
    }
  }
}

/** True when entries between `cursor` and the oldest retained one of `log` were trimmed away unread. `call` wraps the store read in the follower's own deadline. */
export async function fellBehindTrim(
  store: Pick<ChangeLog, 'firstCursor'>,
  log: string,
  cursor: string,
  call: <T>(work: Promise<T>, what: string) => Promise<T> = (work) => work,
): Promise<boolean> {
  if (cursor === LOG_FROM_START) return false
  const first = await call(store.firstCursor(log), `${log} first cursor`) // state-key: prefs:changes, seen:changes, ledger:changes, start-queue:changes, gh:changes, thread-state:changes
  return first !== null && compareCursors(cursor, first) < 0
}
