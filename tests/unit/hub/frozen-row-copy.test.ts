// docketship#2935: the hub keeps each page row as a frozen copy of the row it built. `structuredClone` copied every string of the row too, so the held rows held a second copy of each title, url and key
// that the issue graph and the derived row already hold (about 2 MB on the live hub). The copy now shares the strings and copies only the objects and arrays.
import { describe, expect, it } from 'vitest'
import { frozenCopy } from '../../../packages/hub/src/rows/frozen-row.ts'
import { heapAfterGc } from '../../helpers/link-threads.js'

const row = (i: number) => ({
  key: `story:acme/app#${i}`, title: `Story ${i} `.padEnd(300, 'lorem ipsum '), url: `https://github.com/acme/app/issues/${i}`, labels: ['a', 'b'],
  presentation: { section: 'ready', actions: [{ op: 'start', label: 'Start' }] }, thread: null, note: undefined as string | undefined,
})

describe('frozenCopy (#2935)', () => {
  it('copies the structure, freezes it, and keeps what structuredClone keeps', () => {
    const source = row(1)
    const copy = frozenCopy(source)
    expect(copy).toEqual(structuredClone(source))
    expect('note' in copy).toBe(true)
    expect(copy).not.toBe(source)
    expect(copy.presentation.actions).not.toBe(source.presentation.actions)
    expect(Object.isFrozen(copy)).toBe(true)
    expect(Object.isFrozen(copy.presentation.actions[0])).toBe(true)
    expect(Object.isFrozen(source)).toBe(false)
    expect(() => { (copy.labels as string[]).push('c') }).toThrow(TypeError)
  })

  it('copies a Date, a Map and a Set as structuredClone does', () => {
    const source = { at: new Date('2026-11-10T00:00:00Z'), by: new Map([['a', 1]]), ids: new Set(['x']) }
    const copy = frozenCopy(source)
    expect(copy.at).toEqual(source.at)
    expect(copy.at).not.toBe(source.at)
    expect(copy.by.get('a')).toBe(1)
    expect(copy.ids.has('x')).toBe(true)
  })

  it('adds under 1 MB for 2,000 rows whose strings the source rows already hold (1 MB of structure, 0.7 MB of text)', async () => {
    const sources = Array.from({ length: 2000 }, (_, i) => row(i))
    const before = heapAfterGc()
    const copies = sources.map((source) => frozenCopy(source))
    await new Promise((resolve) => setTimeout(resolve, 5))
    const added = heapAfterGc() - before
    expect(copies).toHaveLength(2000)
    expect(added).toBeLessThan(1_000_000)
  })
})
