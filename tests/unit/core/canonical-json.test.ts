// docketship#2787: `canonicalJson` writes the same text as the sorted-copy form it replaced, for objects whose keys arrive sorted and for objects whose keys do not.
import { describe, expect, it } from 'vitest'
import { canonicalJson } from '../../../src/core/canonical-json.js'

/** The implementation before #2787: every plain object is copied with its keys sorted. */
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
const before = (value: unknown): string | undefined => JSON.stringify(value, (_key, inner: unknown) => (isPlainObject(inner) ? Object.fromEntries(Object.keys(inner).sort().map((key) => [key, inner[key]])) : inner))

const cases: Array<[string, unknown]> = [
  ['keys already sorted', { a: 1, b: [1, 2], c: { d: null, e: 'x' } }],
  ['keys out of order at every depth', { z: 1, a: { y: [{ q: 1, b: 2 }], c: true }, m: 'x' }],
  ['integer-like keys', { 10: 'ten', 9: 'nine', a: 1, '01': 'lead' }],
  ['an own __proto__ key', JSON.parse('{"__proto__": {"x": 1}, "b": 2, "a": 1}')],
  ['a null-prototype object', Object.assign(Object.create(null) as object, { b: 1, a: 2 })],
  ['undefined and function values dropped', { b: undefined, a: () => 1, c: [undefined, () => 1] }],
  ['a Date and a class instance', { at: new Date('2026-11-10T00:00:00Z'), m: new Map([[1, 2]]), s: new Set([1]) }],
  ['an object with toJSON', { b: { toJSON: () => ({ z: 1, a: 2 }) }, a: 0 }],
  ['non-finite numbers and -0', { b: Number.NaN, a: Number.POSITIVE_INFINITY, c: -0 }],
  ['unicode keys in code-unit order', { é: 1, e: 2, Z: 3, '😀': 4, ä: 5 }],
  ['an empty object and array', { b: {}, a: [] }],
  ['a top-level array', [{ b: 1, a: 2 }, 'x', 3]],
  ['a string', 'plain'],
  ['a number', 42],
  ['null', null],
]

describe('canonicalJson', () => {
  it.each(cases)('writes the sorted-copy text for %s', (_what, value) => {
    expect(canonicalJson(value)).toBe(before(value))
  })

  it('writes the same text for one content in two key orders', () => {
    expect(canonicalJson({ a: 1, b: { c: 2, d: 3 } })).toBe(canonicalJson({ b: { d: 3, c: 2 }, a: 1 }))
  })

  it('reads its own text back to the same text', () => {
    for (const [, value] of cases) {
      const text = canonicalJson(value)
      expect(canonicalJson(JSON.parse(text))).toBe(text)
    }
  })

  it('throws for a value with no JSON form', () => {
    expect(() => canonicalJson(undefined)).toThrow(TypeError)
  })
})
