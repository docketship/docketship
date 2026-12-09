import { describe, expect, it } from 'vitest'
import type { AckStorage } from '../../src/page/ack-store.js'
import { loadCachedPayload, saveCachedPayload } from '../../src/page/payload-cache.js'
import { makeHealth, makeRow } from '../helpers/page-row.js'
import { memoryStorage } from '../helpers/memory-storage.js'

describe('payload-cache', () => {
  it('returns null when nothing is stored', () => {
    expect(loadCachedPayload(memoryStorage())).toBeNull()
  })

  it('round-trips rows and health through the same storage', () => {
    const storage = memoryStorage()
    const payload = { rows: [makeRow({ n: 1 }), makeRow({ n: 2 })], health: makeHealth() }
    saveCachedPayload(storage, payload)
    expect(loadCachedPayload(storage)).toEqual(payload)
  })

  it('does not store buildError, so a reload after recovery paints no stale error', () => {
    const storage = memoryStorage()
    saveCachedPayload(storage, { rows: [makeRow()], health: makeHealth({ buildError: 'ENOENT' }) })
    expect(loadCachedPayload(storage)?.health.buildError).toBeNull()
  })

  // #1077: a cache written before `down` existed painted `health.down` as undefined and the page's first paint threw on `.flatMap`.
  it('fills a health list field an older build never wrote, so a newer build still paints', () => {
    const storage = memoryStorage()
    const { down: _down, ...health } = makeHealth()
    storage.setItem('picker:cache', JSON.stringify({ rows: [makeRow()], health }))
    expect(loadCachedPayload(storage)?.health.down).toEqual([])
  })

  // #1198 renamed `PageRow.after` to `blockedBy`: a cached row from before it has no `blockedBy`, and `buildDag` threw "not iterable".
  it('treats a cached row without blockedBy as no cache, so an older build\'s rows are refetched', () => {
    const storage = memoryStorage()
    const { blockedBy: _blockedBy, ...oldRow } = makeRow()
    storage.setItem('picker:cache', JSON.stringify({ rows: [{ ...oldRow, after: [] }], health: makeHealth() }))
    expect(loadCachedPayload(storage)).toBeNull()
  })

  it('treats malformed storage as no cache', () => {
    const storage = memoryStorage()
    for (const raw of ['not json', 'null', '{"rows":3}', '{"rows":[{"key":"x"}],"health":{}}', '{"rows":[],"health":null}']) {
      storage.setItem('picker:cache', raw)
      expect(loadCachedPayload(storage)).toBeNull()
    }
  })

  it('swallows a quota failure on save', () => {
    const full: AckStorage = { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError') } }
    expect(() => saveCachedPayload(full, { rows: [], health: makeHealth() })).not.toThrow()
  })
})
