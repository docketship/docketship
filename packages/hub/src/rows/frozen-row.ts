/**
 * docketship#2935: a frozen copy of a row, for the held rows the hub hands out without a copy. `structuredClone` copies every string as well as every object, and a row's strings (title, url, key,
 * project, repo) are already held by the issue graph and the derived row, so each held row was a second copy of its text (about 2 MB on the live hub). This copy shares the strings.
 * Plain objects and arrays are copied here; any other value (Date, Map, Set) goes to `structuredClone`, as before.
 */
export function frozenCopy<T>(value: T): T {
  return freeze(copy(value))
}

function copy<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) return value.map(copy) as T
  const prototype = Object.getPrototypeOf(value) as unknown
  if (prototype !== Object.prototype && prototype !== null) return structuredClone(value)
  const out: Record<string, unknown> = {}
  for (const [key, inner] of Object.entries(value)) out[key] = copy(inner)
  return out as T
}

function freeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const inner of Object.values(value)) freeze(inner)
  }
  return value
}
