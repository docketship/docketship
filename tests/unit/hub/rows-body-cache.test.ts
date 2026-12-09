// docketship#4008: a replica under three page-poll clients read 909,360 KB RSS at 25:01 with `heapTotalBytes` at 183.6 MB, because each `GET /api/rows` built a fresh 5 MB JSON string and Buffer
// that the allocator kept resident after the free. The body cache answers a repeat read of the same held rows from one Buffer. These tests hold the bytes the reader gets to what `JSON.stringify` gave before.
import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { createRowsBodyCache } from '../../../packages/hub/src/rows-body-cache.ts'

const row = (key: string) => Object.freeze({ key, title: `Title of ${key}` })
const page = (data: object[], extra: Record<string, unknown> = {}) => ({ total: data.length, limit: 5000, skip: 0, data, ...extra })

describe('rows body cache (docketship#4008)', () => {
  it('returns bytes equal to JSON.stringify of the page', () => {
    const cache = createRowsBodyCache(4)
    const body = page([row('a'), row('b')])
    expect(cache.body('/api/rows', body).toString('utf8')).toBe(JSON.stringify(body))
  })

  it('returns the same Buffer for a second read of the same row objects, in a new page object', () => {
    const cache = createRowsBodyCache(4)
    const [a, b] = [row('a'), row('b')]
    const first = cache.body('/api/rows', page([a, b]))
    const second = cache.body('/api/rows', page([a, b]))
    expect(second).toBe(first)
  })

  it('serializes again when a row object is replaced, and the bytes show the new row', () => {
    const cache = createRowsBodyCache(4)
    const a = row('a')
    cache.body('/api/rows', page([a, row('b')]))
    const changed = page([a, row('b2')])
    expect(cache.body('/api/rows', changed).toString('utf8')).toBe(JSON.stringify(changed))
  })

  it('serializes again when the row count, the order or a page scalar changes', () => {
    const cache = createRowsBodyCache(4)
    const [a, b] = [row('a'), row('b')]
    cache.body('/api/rows', page([a, b]))
    for (const next of [page([a]), page([b, a]), page([a, b], { total: 9 }), page([a, b], { skip: 1 })]) {
      expect(cache.body('/api/rows', next).toString('utf8')).toBe(JSON.stringify(next))
    }
  })

  it('keeps one entry per key and drops the least recently read key past the limit', () => {
    const cache = createRowsBodyCache(2)
    const rows = [row('a')]
    const one = cache.body('/one', page(rows))
    cache.body('/two', page(rows))
    cache.body('/one', page(rows))
    cache.body('/three', page(rows))
    expect(cache.size()).toBe(2)
    expect(cache.body('/one', page(rows))).toBe(one)
  })

  it('caches one gzip-compressed Buffer for pages >= 1 KiB and skips tiny pages', () => {
    const cache = createRowsBodyCache(4)
    expect(cache.gzippedBody!('/api/rows?tiny=1', page([row('a')]))).toBeUndefined()
    const rows = Array.from({ length: 40 }, (_, i) => row(`story-${i}`))
    const big = page(rows)
    const first = cache.gzippedBody!('/api/rows', big)
    const second = cache.gzippedBody!('/api/rows', page(rows))
    expect(first).toBeDefined()
    expect(second).toBe(first)
    expect(first!.length).toBeLessThan(Buffer.byteLength(JSON.stringify(big)))
    expect(gunzipSync(first!).toString('utf8')).toBe(JSON.stringify(big))
  })
})
