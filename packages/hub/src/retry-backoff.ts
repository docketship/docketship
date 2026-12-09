// A hub launch run that threw without writing a record stays a pick, so each pass re-sent it and warned again (live, 2026-11-20: 348 warnings for one post-merge sha).
// This keeps the time each such run may next start and the failure text already warned.

/** How long a run that threw without a record waits before the hub sends it again; a post-merge claim a dropped agent link left lasts 20 minutes. */
const RUN_RETRY_DELAY_MS = 5 * 60_000
/** An entry is forgotten this long after its delay ends, so the map holds only recent failures. */
const FORGET_AFTER_MS = 60 * 60_000

export interface RetryBackoff {
  /** Whether `id` is still inside the delay of its last failure. */
  waiting(id: string): boolean
  /** Starts the delay for `id`, and warns `line` only when `text` differs from the failure text last warned for `id`. */
  failed(id: string, text: string, line: string): void
  /** A run of `id` finished; its next failure warns again. */
  cleared(id: string): void
}

export function createRetryBackoff(now: () => Date, warn: (line: string) => void): RetryBackoff {
  const held = new Map<string, { until: number; warned: string }>()
  return {
    waiting: (id) => now().getTime() < (held.get(id)?.until ?? 0),
    failed(id, text, line) {
      const at = now().getTime()
      for (const [key, entry] of held) if (entry.until + FORGET_AFTER_MS < at) held.delete(key)
      if (held.get(id)?.warned !== text) warn(line)
      held.set(id, { until: at + RUN_RETRY_DELAY_MS, warned: text })
    },
    cleared: (id) => void held.delete(id),
  }
}
