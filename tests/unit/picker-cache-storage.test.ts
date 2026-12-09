// #896: the page's row cache (`picker:cache`, megabytes of rows) goes to the raw cache storage only; the preference storage (the bridge's prefs.json) never sees it.
import { describe, expect, it, vi } from 'vitest'
import { prefStorage } from '../../src/page/pref-storage.js'
import { applyDiff, applySnapshot, createPickerState, type PickerStateDeps } from '../../src/page/page-state.js'
import { CACHE_KEY, loadCachedPayload } from '../../src/page/payload-cache.js'
import { makeHealth, makeRow } from '../helpers/page-row.js'
import { memoryStorage } from '../helpers/memory-storage.js'

describe('page row cache storage (#896)', () => {
  it('a snapshot and a diff write the cache to cacheStorage and never to the preference storage', () => {
    const put = vi.fn<(key: string, value: string) => void>()
    const storage = prefStorage({}, memoryStorage(), put)
    const setItem = vi.spyOn(storage, 'setItem')
    const cacheStorage = memoryStorage()
    const deps: PickerStateDeps = { storage, cacheStorage, selectionStorage: memoryStorage(), now: () => '2026-10-26T12:00:00.000Z' }
    const start = createPickerState({ rows: [makeRow({ n: 1 })], health: makeHealth() }, deps)

    const afterSnapshot = applySnapshot(start, { rows: [makeRow({ n: 2 })], health: makeHealth() }, deps)
    expect(loadCachedPayload(cacheStorage)?.rows.map((r) => r.key)).toEqual(['story:o/r#2'])
    applyDiff(afterSnapshot, { upsert: [makeRow({ n: 3 })], remove: [], health: makeHealth() }, deps)
    expect(loadCachedPayload(cacheStorage)?.rows.map((r) => r.key)).toEqual(['story:o/r#2', 'story:o/r#3'])

    expect(setItem.mock.calls.filter(([key]) => key === CACHE_KEY)).toEqual([])
    expect(put.mock.calls.filter(([key]) => key === CACHE_KEY)).toEqual([])
  })

  it('prefStorage does not forward the cache key to put', () => {
    const put = vi.fn<(key: string, value: string) => void>()
    const mirror = memoryStorage()
    const storage = prefStorage({}, mirror, put)
    storage.setItem(CACHE_KEY, '{"rows":[]}')
    storage.setItem('other', 'v')
    expect(put.mock.calls).toEqual([['other', 'v']])
  })
})
