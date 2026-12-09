// #2584: JSON text with object keys in code-unit order at every depth, so two values with the same content and different key order give the same string.
// The hub store compares stored `data` on it to decide whether an upsert changed anything.

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** True when `keys` is already in `sort()` order (code-unit order). */
const inOrder = (keys: readonly string[]): boolean => {
  for (let i = 1; i < keys.length; i++) if (keys[i - 1]! > keys[i]!) return false
  return true
}

/** `JSON.stringify` with sorted object keys. Array order is kept. Throws a TypeError for a value JSON cannot hold (`undefined`, a function, a symbol at the top level). */
export function canonicalJson(value: unknown): string {
  const json = JSON.stringify(value, (_key, inner: unknown) => {
    if (!isPlainObject(inner)) return inner
    // docketship#2787: an object whose keys are already in order is written as it is, with no sorted copy (an object parsed from canonical text always is).
    const keys = Object.keys(inner)
    if (inOrder(keys)) return inner
    // `fromEntries` defines own properties, so a data key named `__proto__` stays a key.
    return Object.fromEntries(keys.sort().map((key) => [key, inner[key]]))
  })
  if (json === undefined) throw new TypeError('canonicalJson: the value has no JSON form')
  return json
}
