/** More changes than this to one row key inside `ROW_CHURN_WINDOW_MS` is churn. */
export const ROW_CHURN_LIMIT = 20
export const ROW_CHURN_WINDOW_MS = 60_000
/** `rows-applied` lists at most this many row keys. */
const ROW_KEYS_LIMIT = 10

/** The `keys` and `keysMore` fields of a `rows-applied` event: the first `ROW_KEYS_LIMIT` keys, and how many more there were. */
export function rowKeysFields(keys: readonly string[]): { keys: string[]; keysMore?: number } {
  const shown = keys.slice(0, ROW_KEYS_LIMIT)
  return keys.length > shown.length ? { keys: shown, keysMore: keys.length - shown.length } : { keys: shown }
}

export interface RowChurn {
  key: string
  changes: number
  windowMs: number
}

/**
 * Counts changes per row key over a sliding window. `note` returns the keys that just crossed `ROW_CHURN_LIMIT`;
 * a key reports at most once per window, so a row that changes every 100 ms yields one event a minute.
 */
export function createRowChurnTracker(now: () => number): { note(keys: readonly string[]): RowChurn[] } {
  const changes = new Map<string, number[]>()
  const reportedAt = new Map<string, number>()
  return {
    note(keys) {
      const at = now()
      const out: RowChurn[] = []
      for (const key of keys) {
        const recent = (changes.get(key) ?? []).filter((t) => at - t < ROW_CHURN_WINDOW_MS)
        recent.push(at)
        changes.set(key, recent)
        const last = reportedAt.get(key)
        if (recent.length > ROW_CHURN_LIMIT && (last === undefined || at - last >= ROW_CHURN_WINDOW_MS)) {
          reportedAt.set(key, at)
          out.push({ key, changes: recent.length, windowMs: ROW_CHURN_WINDOW_MS })
        }
      }
      for (const [key, times] of changes) if (times.every((t) => at - t >= ROW_CHURN_WINDOW_MS)) changes.delete(key)
      return out
    },
  }
}
