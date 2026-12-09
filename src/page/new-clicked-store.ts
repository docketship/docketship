import type { AckStorage } from './ack-store.js'

/**
 * No zod or node imports here (same constraint as `ack-store.ts`: `src/page/main.tsx` bundles this
 * module for the browser).
 */

// PICKER-62: the ids of New-section rows the owner has expanded, opened or started, as one JSON array
// string. Goes through the same bridge-backed storage as the acks (PICKER-54), so it survives a
// reload and a switch between hostnames.
const STORAGE_KEY = 'picker:newClicked'

/** Reads the clicked ids. Malformed or absent storage yields an empty set. */
export function loadNewClicked(storage: AckStorage): Set<string> {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? '[]')
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

export function saveNewClicked(storage: AckStorage, ids: ReadonlySet<string>): void {
  storage.setItem(STORAGE_KEY, JSON.stringify([...ids]))
}

// The ids of New-section rows the owner cleared with the section's Clear button. A cleared row leaves the New list and keeps its own section.
const CLEARED_KEY = 'picker:newCleared'

/** Reads the cleared ids. Malformed or absent storage yields an empty set. */
export function loadNewCleared(storage: AckStorage): Set<string> {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(CLEARED_KEY) ?? '[]')
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

export function saveNewCleared(storage: AckStorage, ids: ReadonlySet<string>): void {
  storage.setItem(CLEARED_KEY, JSON.stringify([...ids]))
}
