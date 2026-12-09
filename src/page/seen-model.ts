/**
 * #896: what a viewer has seen, shared by the bridge (`seen-store.ts`) and the page. No zod or node imports here (same constraint as
 * `ack-store.ts`: `src/page/main.tsx` bundles this module for the browser).
 */

/** `ack`: row key to the status it was acknowledged at. `new-clicked`, `new-cleared`: the row keys, each with the value `1`. */
export const SEEN_KINDS = ['ack', 'new-clicked', 'new-cleared'] as const
export type SeenKind = (typeof SEEN_KINDS)[number]

export type SeenEntries = Record<string, string>
export type SeenSnapshot = Record<SeenKind, SeenEntries>

/** The preference key each kind used before #896, which the page's stores still read and write in memory. */
export const SEEN_PREF_KEYS: Record<SeenKind, string> = {
  ack: 'picker:acks',
  'new-clicked': 'picker:newClicked',
  'new-cleared': 'picker:newCleared',
}

export function emptySeen(): SeenSnapshot {
  return { ack: {}, 'new-clicked': {}, 'new-cleared': {} }
}

export function seenKindOfPrefKey(prefKey: string): SeenKind | undefined {
  return SEEN_KINDS.find((kind) => SEEN_PREF_KEYS[kind] === prefKey)
}

/** The entries in a stored value: an object of strings for `ack`, an array of strings for the two id sets. Malformed input yields none. */
export function seenEntriesFromValue(kind: SeenKind, raw: string | null): SeenEntries {
  if (raw === null) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (kind === 'ack') {
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
      return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    }
    return Array.isArray(parsed) ? Object.fromEntries(parsed.filter((id): id is string => typeof id === 'string').map((id) => [id, '1'])) : {}
  } catch {
    return {}
  }
}

/** The stored value for `entries`, in the shape `seenEntriesFromValue` reads. */
export function seenValueFromEntries(kind: SeenKind, entries: SeenEntries): string {
  return JSON.stringify(kind === 'ack' ? entries : Object.keys(entries))
}

/** The keys whose value differs between `before` and `after`: the new value, or null for a key `after` dropped. */
export function seenChanges(before: SeenEntries, after: SeenEntries): Record<string, string | null> {
  const changes: Record<string, string | null> = {}
  for (const [key, value] of Object.entries(after)) if (before[key] !== value) changes[key] = value
  for (const key of Object.keys(before)) if (!(key in after)) changes[key] = null
  return changes
}
