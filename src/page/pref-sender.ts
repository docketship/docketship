/**
 * #917: no zod or node imports here (same constraint as `seen-sender.ts`: `src/page/main.tsx` bundles this module for the browser).
 */

import { HttpFailure } from './retry-after.js'

const PREF_RETRY_FIRST_MS = 1_000
/** The longest wait between two attempts. */
export const PREF_RETRY_MAX_MS = 30_000

/** A 4xx other than a request timeout (408) or a rate limit (429). */
function isRefusal(err: unknown): boolean {
  return err instanceof HttpFailure && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429
}

/**
 * The page's `PUT /api/me/prefs/:key` sender (`prefStorage`'s `put` callback). A pref is a whole value, so the queue holds one
 * value per key and a later write replaces an earlier one. One put is in flight at a time, in the order keys were first queued.
 * A key leaves the queue only when its put succeeds with the value still queued; a put that fails leaves it there, and the next attempt waits twice as long as
 * the last (1s, 2s, 4s, up to `PREF_RETRY_MAX_MS`) until a put succeeds. Values live in memory only: a closed tab forgets what it
 * could not send.
 */
export function createPrefSender(save: (key: string, value: string) => Promise<void>): (key: string, value: string) => void {
  const queue = new Map<string, string>()
  let sending = false
  let retry: ReturnType<typeof setTimeout> | undefined
  let wait = PREF_RETRY_FIRST_MS

  async function flush(): Promise<void> {
    if (sending) return
    sending = true
    while (queue.size > 0) {
      const [key, value] = queue.entries().next().value as [string, string]
      try {
        await save(key, value)
        // A write that landed during the put replaced the queued value; it stays queued.
        if (queue.get(key) === value) queue.delete(key)
      } catch (err) {
        // A 4xx means the bridge refuses this key as sent; the same put fails every time, so drop it and let the keys behind it go.
        if (isRefusal(err)) {
          console.warn(`picker: the bridge refused preference ${key}; not retrying`)
          if (queue.get(key) === value) queue.delete(key)
          continue
        }
        console.warn(`picker: failed to persist preference ${key} to the bridge; retrying in ${wait / 1000}s`)
        retry = setTimeout(() => {
          retry = undefined
          void flush()
        }, wait)
        wait = Math.min(wait * 2, PREF_RETRY_MAX_MS)
        break
      }
      wait = PREF_RETRY_FIRST_MS
    }
    sending = false
  }

  return (key, value) => {
    queue.set(key, value)
    // A write during a backoff wait rides the next attempt instead of starting a second timer.
    if (retry === undefined) void flush()
  }
}
