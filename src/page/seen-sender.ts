import { SEEN_KINDS, type SeenKind } from './seen-model.js'

/**
 * #898: no zod or node imports here (same constraint as `seen-model.ts`: `src/page/main.tsx` bundles this module for the browser).
 */

type Entries = Record<string, string | null>

const SEEN_RETRY_FIRST_MS = 1_000
/** The longest wait between two attempts. */
export const SEEN_RETRY_MAX_MS = 30_000

/** A save the hub refused for good (a bad request, a refused token, another viewer's record, a missing record): sending it again cannot succeed. */
const isPermanent = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number' && [400, 401, 403, 404].includes(error.status)

/**
 * The page's `PATCH /api/rows/seen/<login>` sender (`prefStorage`'s `seen` callback). Each call queues its keys; one post per kind carries every
 * queued key, and one post is in flight at a time. A post that fails puts its keys back in the queue, under any newer value a write
 * queued meanwhile, and the next attempt waits twice as long as the last (1s, 2s, 4s, up to `SEEN_RETRY_MAX_MS`) until a post
 * succeeds. Keys live in memory only: a closed tab forgets what it could not send.
 */
export function createSeenSender(
  save: (kind: SeenKind, entries: Entries) => Promise<void>,
): (kind: SeenKind, entries: Entries) => void {
  let queue: Partial<Record<SeenKind, Entries>> = {}
  let sending = false
  let retry: ReturnType<typeof setTimeout> | undefined
  let wait = SEEN_RETRY_FIRST_MS

  async function flush(): Promise<void> {
    if (sending) return
    sending = true
    while (Object.keys(queue).length > 0) {
      const batch = queue
      queue = {}
      let failed = false
      for (const kind of SEEN_KINDS) {
        const entries = batch[kind]
        if (entries === undefined) continue
        if (failed) {
          requeue(kind, entries)
          continue
        }
        try {
          await save(kind, entries)
        } catch (error) {
          if (isPermanent(error)) {
            console.warn(`picker: the hub refused the ${kind} entries and they are dropped: ${error instanceof Error ? error.message : String(error)}`)
            continue
          }
          failed = true
          requeue(kind, entries)
        }
      }
      if (failed) {
        console.warn(`picker: failed to persist acks to the hub; retrying in ${wait / 1000}s`)
        retry = setTimeout(() => {
          retry = undefined
          void flush()
        }, wait)
        wait = Math.min(wait * 2, SEEN_RETRY_MAX_MS)
        break
      }
      wait = SEEN_RETRY_FIRST_MS
    }
    sending = false
  }

  /** Puts a failed post's keys back, except a key a newer write already queued. */
  function requeue(kind: SeenKind, entries: Entries): void {
    queue[kind] = { ...entries, ...queue[kind] }
  }

  return (kind, entries) => {
    queue[kind] = { ...queue[kind], ...entries }
    // A write during a backoff wait rides the next attempt instead of starting a second timer.
    if (retry === undefined) void flush()
  }
}
