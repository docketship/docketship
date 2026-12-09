// docketship#3339: `renameText` and `renameValue` move the slug `docketship/docketship` to `docketship/docketship-dev` in a key or a stored value, as a whole token, so a second pass changes nothing.
import { describe, expect, it } from 'vitest'
import { parseSlugPair, renameText, renameValue } from '../../src/core/repo-rename.ts'

const pair = { from: 'docketship/docketship', to: 'docketship/docketship-dev' }

describe('parseSlugPair', () => {
  it('takes two owner/repo names that differ', () => {
    expect(parseSlugPair('a/b', 'a/c')).toEqual({ from: 'a/b', to: 'a/c' })
  })
  it.each([['a', 'a/c'], ['a/b', 'a'], ['a/b', 'a/b'], ['a/b', 'A/B'], ['', 'a/c'], ['a/b/c', 'a/c']])('rejects %s -> %s', (from, to) => {
    expect(() => parseSlugPair(from, to)).toThrow()
  })
})

describe('renameText', () => {
  it.each([
    ['story:docketship/docketship#12', 'story:docketship/docketship-dev#12'],
    ['gh:docketship/docketship:issues', 'gh:docketship/docketship-dev:issues'],
    ['https://github.com/docketship/docketship/issues/5', 'https://github.com/docketship/docketship-dev/issues/5'],
    ['github docketship/docketship', 'github docketship/docketship-dev'],
    ['verify:docketship/docketship#9@abc', 'verify:docketship/docketship-dev#9@abc'],
    ['see docketship/docketship.', 'see docketship/docketship-dev.'],
    ['Docketship/Docketship#3', 'docketship/docketship-dev#3'],
  ])('%s -> %s', (before, after) => {
    expect(renameText(before, pair)).toBe(after)
  })

  it('leaves a longer repo name, a prefixed owner and the new slug alone', () => {
    for (const text of ['docketship/docketship-dev#1', 'docketship/docketship-x', 'docketship/docketship.js', 'xdocketship/docketship', 'a-docketship/docketship', 'docketship/docketshipper']) {
      expect(renameText(text, pair)).toBe(text)
    }
  })

  it('rewrites every occurrence in one string', () => {
    expect(renameText('docketship/docketship#1 blocks docketship/docketship#2', pair)).toBe('docketship/docketship-dev#1 blocks docketship/docketship-dev#2')
  })

  it('is idempotent', () => {
    const once = renameText('story:docketship/docketship#12 and docketship/docketship-dev#3', pair)
    expect(renameText(once, pair)).toBe(once)
  })
})

describe('renameValue', () => {
  it('rewrites strings inside objects and arrays, keeps other values, and reports a change', () => {
    const input = { repo: 'docketship/docketship', n: 4, ok: true, none: null, list: ['x', 'story:docketship/docketship#1'], nested: { url: 'https://github.com/docketship/docketship/pull/2' } }
    expect(renameValue(input, pair)).toEqual({
      changed: true,
      value: { repo: 'docketship/docketship-dev', n: 4, ok: true, none: null, list: ['x', 'story:docketship/docketship-dev#1'], nested: { url: 'https://github.com/docketship/docketship-dev/pull/2' } },
    })
  })

  it('rewrites an object key that holds the slug', () => {
    expect(renameValue({ 'docketship/docketship#1': 1 }, pair)).toEqual({ changed: true, value: { 'docketship/docketship-dev#1': 1 } })
  })

  it('reports no change and returns the input for a value without the slug', () => {
    const input = { a: ['b'], c: 1 }
    const out = renameValue(input, pair)
    expect(out.changed).toBe(false)
    expect(out.value).toBe(input)
  })
})
