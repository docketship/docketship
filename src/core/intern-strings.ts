/**
 * docketship#3013: the hub decodes thousands of records (threads, ledger launches, automation records, mirror issues) whose short strings repeat: a thread id sits in the thread, its launch and its
 * automation records, each decoded into its own heap string. About 11 MB of the live hub's heap was extra copies of such strings.
 *
 * `internStrings` replaces each string of `MIN_LENGTH` characters or more inside a decoded value with V8's internalized copy of it, which the engine's string table holds once per distinct value.
 * The table is weak: a string no record holds any more is collected, so the pool needs no size cap and no eviction (a capped Map of 32,768 strings thrashed on the replica's roughly 130,000 distinct strings
 * and cost 5 MB of table). The copy is a property key: `Object.keys({ [text]: 0 })[0]` is the internalized string. A string that reads as an array index ("123") comes back unshared, with its value unchanged.
 *
 * docketship#3995: a string of any length over `MIN_LENGTH` is pooled. A cap of 255 characters left every message text and issue body its own copy: one Mac that reported its threads under two machine
 * names held 5,334 identical thread records twice, 13.2 MB of message text over 255 characters, and two replicas on one data copy read 13.4 MB less heap for the thread sets with the cap removed.
 * V8 hashes only the first 16,383 characters of a longer string and then its length, so equal-length long strings share a table bucket; the live data holds 14,714 distinct strings over 255 characters.
 */
const MIN_LENGTH = 4

const internalized = (text: string): string => Object.keys({ [text]: 0 })[0] ?? text

/** Replaces each pooled-length string inside `value` with its internalized copy, editing plain objects and arrays in place, and returns `value`. A frozen object is left as it is. */
export function internStrings<T>(value: T): T {
  walk(value)
  return value
}

function walk(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const item: unknown = value[i]
      if (typeof item === 'string') {
        if (item.length >= MIN_LENGTH) value[i] = internalized(item)
      } else walk(item)
    }
    return
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    const item = record[key]
    if (typeof item === 'string') {
      if (item.length >= MIN_LENGTH) record[key] = internalized(item)
    } else walk(item)
  }
}
