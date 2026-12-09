// #2230: the shared `reviewed` set as a reader sees it. `load` replaces the cache with the set; the hub reloads only when the set's `recordver` moved; a reload keeps a mark the
// reader has not written yet; when the file and the set disagree the newer mark wins, so each record carries the mark's time with the sha.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ReviewedStore } from '../../src/state/reviewed-store.js'
import { createSharedReviewed } from '../../src/state/shared-reviewed.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'
import type { StateStore } from '../../src/state/state-store.js'

const KEY = 'pr:acme/app#32'
const T = (n: number): Date => new Date(Date.UTC(2026, 10, 5, 12, 0, n))
const rec = (headSha: string, n: number) => ({ headSha, at: T(n).toISOString() })
const fileOf = (): ReviewedStore => new ReviewedStore(join(mkdtempSync(join(tmpdir(), 'reviewed-')), 'reviewed.json'))

/** The memory store with a `recordver:reviewed` counter that every record write bumps, as the Redis store keeps one, and a count of full reads. */
const counted = () => {
  const store = createMemoryStateStore()
  let version = 0
  const reads = { all: 0 }
  const wrapped: StateStore = new Proxy(store, {
    get(target, prop) {
      if (prop === 'get') return async (key: string) => (key === 'recordver:reviewed' ? version : target.get(key))
      if (prop === 'getAllRecords') return (set: string) => { reads.all += 1; return target.getAllRecords(set) }
      if (prop === 'putRecords' || prop === 'deleteRecords') return (...args: unknown[]) => { version += 1; return (Reflect.get(target, prop) as (...a: unknown[]) => Promise<void>).apply(target, args) }
      return Reflect.get(target, prop)
    },
  })
  return { store: wrapped, reads }
}

describe('createSharedReviewed (#2230)', () => {
  it('load replaces the cache with the set, so a mark pruned from the set drops out', async () => {
    const store = createMemoryStateStore()
    await store.putRecords('reviewed', { [KEY]: rec('a'.repeat(40), 1), 'pr:acme/app#33': rec('b'.repeat(40), 1) })
    const reader = createSharedReviewed({ store, now: () => T(9) })
    await reader.load()
    expect(reader.has(KEY, 'a'.repeat(40))).toBe(true)
    await store.deleteRecords('reviewed', [KEY])
    await reader.load()
    expect(reader.get(KEY)).toBeUndefined()
    expect(reader.get('pr:acme/app#33')).toBe('b'.repeat(40))
  })

  it('load reads a record with no time (a bare sha) as the oldest mark', async () => {
    const store = createMemoryStateStore()
    await store.putRecords('reviewed', { [KEY]: 'c'.repeat(40) })
    const reader = createSharedReviewed({ store, now: () => T(9) })
    await reader.load()
    expect(reader.get(KEY)).toBe('c'.repeat(40))
  })

  it('reads the set again only when its recordver moved, and moves version() only when a mark changed', async () => {
    const { store, reads } = counted()
    const reader = createSharedReviewed({ store, now: () => T(9) })
    await reader.load()
    await reader.load()
    await reader.load()
    expect(reads.all).toBe(1)
    const before = reader.version()
    await store.putRecords('reviewed', { [KEY]: rec('a'.repeat(40), 1) })
    await reader.load()
    expect(reads.all).toBe(2)
    expect(reader.version()).toBeGreaterThan(before)
    const settled = reader.version()
    await reader.load()
    expect(reads.all).toBe(2)
    expect(reader.version()).toBe(settled)
  })

  it('a store with no recordver counter is read on every load', async () => {
    const store = createMemoryStateStore()
    let reads = 0
    const counting: StateStore = new Proxy(store, { get: (target, prop) => (prop === 'getAllRecords' ? (set: string) => { reads += 1; return target.getAllRecords(set) } : Reflect.get(target, prop)) })
    const reader = createSharedReviewed({ store: counting, now: () => T(9) })
    await reader.load()
    await reader.load()
    expect(reads).toBe(2)
  })

  it('a reload does not overwrite this reader\'s own mark that has not reached the store', async () => {
    const store = createMemoryStateStore()
    await store.putRecords('reviewed', { [KEY]: rec('1'.repeat(40), 1) })
    // The write is held back until `release`, so the mark is pending when `load` runs.
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const slow: StateStore = new Proxy(store, { get: (target, prop) => (prop === 'putRecords' ? async (set: string, records: Record<string, unknown>) => { await gate; return target.putRecords(set, records) } : Reflect.get(target, prop)) })
    const bridge = createSharedReviewed({ store: slow, now: () => T(5) })
    await bridge.load()
    bridge.mark(KEY, '2'.repeat(40))
    await bridge.load()
    expect(bridge.get(KEY)).toBe('2'.repeat(40))
    release()
    await bridge.flush()
    await bridge.load()
    expect(bridge.get(KEY)).toBe('2'.repeat(40))
    expect(await store.getRecords('reviewed', [KEY])).toEqual({ [KEY]: rec('2'.repeat(40), 5) })
  })

  it('writes the mark time with the sha', async () => {
    const store = createMemoryStateStore()
    const reader = createSharedReviewed({ store, now: () => T(7) })
    reader.mark(KEY, 'a'.repeat(40))
    await reader.flush()
    expect(await store.getRecords('reviewed', [KEY])).toEqual({ [KEY]: rec('a'.repeat(40), 7) })
  })

  it('when the file and the set disagree the newer mark wins, whichever holds it', async () => {
    const file = fileOf()
    file.markAt(KEY, 'f'.repeat(40), T(1).toISOString())
    const store = createMemoryStateStore()
    await store.putRecords('reviewed', { [KEY]: rec('5'.repeat(40), 2) })
    const setNewer = createSharedReviewed({ store, file, now: () => T(9) })
    await setNewer.load()
    expect(setNewer.get(KEY)).toBe('5'.repeat(40))

    const file2 = fileOf()
    file2.markAt(KEY, 'f'.repeat(40), T(3).toISOString())
    const fileNewer = createSharedReviewed({ store, file: file2, now: () => T(9) })
    await fileNewer.load()
    expect(fileNewer.get(KEY)).toBe('f'.repeat(40))
    expect(fileNewer.has(KEY, 'f'.repeat(40))).toBe(true)
  })

  it('a file mark with no time (the old format) loses to any timed mark in the set, and stands when the set has none', async () => {
    const file = fileOf()
    file.mark(KEY, 'f'.repeat(40))
    const store = createMemoryStateStore()
    const alone = createSharedReviewed({ store, file, now: () => T(9) })
    await alone.load()
    expect(alone.get(KEY)).toBe('f'.repeat(40))
    await store.putRecords('reviewed', { [KEY]: rec('5'.repeat(40), 1) })
    await alone.load()
    expect(alone.get(KEY)).toBe('5'.repeat(40))
  })
})
