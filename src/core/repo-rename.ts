// docketship#3339: `docketship repo-rename <old> <new>` moves every stored key and value from one GitHub repo slug to another. This module is the pure part: whether a
// string holds the slug as a whole token, and the same string with the new slug in its place. No I/O.

export interface SlugPair {
  /** The slug stored today, `owner/repo`. */
  from: string
  /** The slug to store, `owner/repo`. */
  to: string
}

const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/** A pair of `owner/repo` names that differ. Throws on a name that is not `owner/repo` or on two names that GitHub reads as one repo (it compares without case). */
export function parseSlugPair(from: string, to: string): SlugPair {
  for (const slug of [from, to]) if (!SLUG.test(slug)) throw new Error(`${JSON.stringify(slug)} is not an owner/repo name`)
  if (from.toLowerCase() === to.toLowerCase()) throw new Error(`${from} and ${to} name the same repo`)
  return { from, to }
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')

/**
 * The slug as a whole token. Not preceded by a word character, `.` or `-` (so `x-docketship/docketship` and `host.docketship/docketship` stay), and not followed by a word
 * character, `-` or `.` plus a word character (so `docketship/docketship-dev`, the new slug, never matches the old one, and a second run changes nothing).
 */
function matcher(pair: SlugPair): RegExp {
  return new RegExp(`(?<![\\w.-])${escape(pair.from)}(?![\\w-]|\\.\\w)`, 'gi')
}

/** `text` with each whole-token occurrence of the old slug replaced by the new one; a match typed all in lower case gets the new slug in lower case. */
export function renameText(text: string, pair: SlugPair): string {
  return text.replace(matcher(pair), (found) => (found === found.toLowerCase() ? pair.to.toLowerCase() : pair.to))
}

/** `value` with every string, array item and object key renamed, and whether anything changed. A value with no slug comes back as the same object. */
export function renameValue(value: unknown, pair: SlugPair): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    const next = renameText(value, pair)
    return { value: next, changed: next !== value }
  }
  if (Array.isArray(value)) {
    const parts = value.map((item) => renameValue(item, pair))
    return parts.some((part) => part.changed) ? { value: parts.map((part) => part.value), changed: true } : { value, changed: false }
  }
  if (typeof value !== 'object' || value === null) return { value, changed: false }
  let changed = false
  const next: Record<string, unknown> = {}
  for (const [key, inner] of Object.entries(value)) {
    const part = renameValue(inner, pair)
    const nextKey = renameText(key, pair)
    next[nextKey] = part.value
    changed ||= part.changed || nextKey !== key
  }
  return changed ? { value: next, changed: true } : { value, changed: false }
}
