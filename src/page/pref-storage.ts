import type { AckStorage } from './ack-store.js'
import { CACHE_KEY } from './payload-cache.js'
import { SEEN_KINDS, SEEN_PREF_KEYS, seenChanges, seenEntriesFromValue, seenKindOfPrefKey, seenValueFromEntries, type SeenKind } from './seen-model.js'

/**
 * PICKER-54: seeds the bridge-backed storage adapter from whatever this
 * origin's own `localStorage` already holds, so first paint stays instant
 * (no fetch before this snapshot) and a same-origin repeat visit sees no
 * change in behavior. A generic sweep of every key, not a hardcoded list of
 * picker-specific names: acks, project selection, group-by, the provider/
 * runtime-mode picks (`provider-pref.ts`) all happen to live in the same
 * `localStorage`-backed store.
 */
export function currentLocalStorageSnapshot(mirror: AckStorage): Record<string, string> {
  const snapshot: Record<string, string> = {}
  try {
    for (const key of Object.keys(localStorage)) {
      const value = mirror.getItem(key)
      if (value !== null) snapshot[key] = value
    }
  } catch {
    console.warn('picker: localStorage is unavailable; starting with no locally-seeded preferences')
  }
  return snapshot
}

/**
 * No zod or node imports here (same constraint as `grid.ts`/`project-select.ts`:
 * `src/page/main.ts` bundles this module for the browser).
 */

/**
 * PICKER-54: an `AckStorage`-shaped adapter (duck-typed, so it also satisfies
 * `project-select.ts`'s `Storage`) backed by an in-memory map seeded from the bridge's own
 * `GET /api/me/prefs` snapshot (`initial`). `setItem` writes through to `mirror` (the real
 * `localStorage`-backed `defaultStorage()`, so a same-origin repeat visit's fast cached-paint
 * path, which this adapter does not replace, still sees the latest value; see `main.tsx`'s
 * cached branch) and fires `put` (a `PUT /api/me/prefs/:key` call) in the background.
 *
 * #896: with `seen` given, the acks and the two New-marker sets keep the whole value in memory but leave the prefs: `seen` gets only
 * the keys a write changed (`POST /api/rows/seen`), so a tab loaded earlier cannot erase another tab's keys. `applySeen` merges the
 * bridge's record into memory (the bridge's value wins on a shared key) without calling `seen`.
 */
export function prefStorage(
  initial: Record<string, string>,
  mirror: AckStorage,
  put: (key: string, value: string) => void,
  seen?: (kind: SeenKind, entries: Record<string, string | null>) => void,
): AckStorage {
  const data = new Map(Object.entries(initial))
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      const before = data.get(key)
      if (before === value) return
      data.set(key, value)
      mirror.setItem(key, value)
      const kind = seen === undefined ? undefined : seenKindOfPrefKey(key)
      if (kind !== undefined) {
        const changes = seenChanges(seenEntriesFromValue(kind, before ?? null), seenEntriesFromValue(kind, value))
        if (Object.keys(changes).length > 0) seen?.(kind, changes)
        return
      }
      // #896: the row cache is megabytes and rewritten on every frame; it belongs in the browser only, never in the bridge's prefs.json.
      if (key !== CACHE_KEY) put(key, value)
    },
    applySeen: (snapshot) => {
      for (const kind of SEEN_KINDS) {
        const key = SEEN_PREF_KEYS[kind]
        const merged = { ...seenEntriesFromValue(kind, data.get(key) ?? null), ...snapshot[kind] }
        if (!data.has(key) && Object.keys(merged).length === 0) continue
        const value = seenValueFromEntries(kind, merged)
        if (data.get(key) === value) continue
        data.set(key, value)
        mirror.setItem(key, value)
      }
    },
  }
}
