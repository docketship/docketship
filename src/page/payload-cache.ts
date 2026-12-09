import type { PageHealth, PageRowsPayload } from '../core/page-rows-types.js'
import type { AckStorage } from './ack-store.js'

/** The storage key of the page's row cache; `pref-storage.ts` refuses to forward it to the bridge (#896). */
export const CACHE_KEY = 'picker:cache'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The fields the page reads at once on mount: enough to keep a malformed entry from crashing the first paint, without re-validating every `PageRow` field. */
function isRowShape(value: unknown): boolean {
  if (!isRecord(value)) return false
  const { presentation, state, annotations } = value
  return (
    typeof value.key === 'string' &&
    typeof value.project === 'string' &&
    Array.isArray(value.blockedBy) &&
    isRecord(state) &&
    isRecord(annotations) &&
    isRecord(presentation) &&
    typeof presentation.section === 'string' &&
    Array.isArray(presentation.actions)
  )
}

function isHealthShape(value: unknown): boolean {
  return isRecord(value) && typeof value.asOf === 'string' && isRecord(value.tier) && Array.isArray(value.environments) && Array.isArray(value.t3)
}

/**
 * The health as the page can paint it: `buildError`, `unreachable`, `autoMergeNoPrRows`, `relay` and `store` are transient, so a saved one would repaint a
 * recovered banner on reload, and a cache written by an older build predates any list field added since (#1077's `down`), which paints
 * as empty rather than crashing the first paint on an absent array.
 */
function cacheableHealth(health: PageHealth): PageHealth {
  return {
    ...health,
    buildError: null,
    unreachable: [],
    autoMergeNoPrRows: [],
    relay: null,
    store: null,
    down: Array.isArray(health.down) ? health.down : [],
  }
}

/** Reads the page's last rows and health (`page-state.ts`'s `applySnapshot` and `applyDiff` keep them current). Absent or malformed storage yields `null`. */
export function loadCachedPayload(storage: AckStorage): PageRowsPayload | null {
  const raw = storage.getItem(CACHE_KEY)
  if (raw === null) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed) || !Array.isArray(parsed.rows) || !parsed.rows.every(isRowShape) || !isHealthShape(parsed.health)) return null
    // The shape checks above are the validation; the fields beyond them are the server's, as they were when saved.
    const payload = parsed as unknown as PageRowsPayload
    return { ...payload, health: cacheableHealth(payload.health) }
  } catch {
    return null
  }
}

/**
 * Persists the latest rows and health as the fallback for the next reload, so `main.tsx` can paint at once instead of blocking on a fetch.
 * Best effort: a quota-exceeded `setItem` is plausible and caching is a next-reload nicety, so a failure is skipped.
 */
export function saveCachedPayload(storage: AckStorage, payload: PageRowsPayload): void {
  try {
    storage.setItem(CACHE_KEY, JSON.stringify({ rows: payload.rows, health: cacheableHealth(payload.health) }))
  } catch {
    // See doc comment above.
  }
}

/**
 * docketship#5470: drops the saved rows after a write that changes what they show (a lesson accepted or retired moves its Needs card), so the next Rows or Needs open reads the hub
 * instead of drawing the old state first. Best effort: storage that refuses removal keeps the old cache, which the next snapshot replaces.
 */
export function clearCachedPayload(storage: { removeItem(key: string): void }): void {
  try {
    storage.removeItem(CACHE_KEY)
  } catch {
    // See doc comment above.
  }
}
