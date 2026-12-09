// docketship#4008: the JSON body of a `GET /api/rows` read, kept for the next read of the same held rows. A page read of every row serializes to about 5 MB; built per request, the string and the Buffer
// were freed and stayed resident in the allocator (a replica under three polling pages read 909,360 KB RSS at 25:01 with a 183.6 MB V8 heap; one cached Buffer read +9 MB in the same loop, against +90 MB
// for a body built per request, in `docs/contributing/replica-heap-read.md`). The held rows are frozen and reused by identity from one compute to the next (docketship#2873), so a page whose rows are all
// the same objects, in the same order, with the same scalars, serializes to the same bytes.

import { gzipSync } from 'node:zlib'

const GZIP_MIN_BYTES = 1024

interface Entry {
  /** `JSON.stringify` of the page with its rows left out: `total`, `limit`, `skip` and any other field. */
  head: string
  rows: readonly object[]
  body: Buffer
  gzipped?: Buffer
}

export interface RowsBodyCache {
  /** The page as UTF-8 JSON, equal to `JSON.stringify(page)`. The Buffer is shared across reads: a caller does not change it. */
  body(key: string, page: { data: readonly object[] }): Buffer
  /** The same page gzip-compressed once per cached entry when it is at least 1 KiB, or undefined for small responses. */
  gzippedBody?(key: string, page: { data: readonly object[] }): Buffer | undefined
  size(): number
}

/** Holds the last body for each of at most `limit` keys (a request path and query), least recently read first out. */
export function createRowsBodyCache(limit: number): RowsBodyCache {
  const entries = new Map<string, Entry>()
  const entryFor = (key: string, page: { data: readonly object[] }): Entry => {
    const head = JSON.stringify({ ...page, data: [] })
    const held = entries.get(key)
    if (held !== undefined && held.head === head && held.rows.length === page.data.length && held.rows.every((row, i) => row === page.data[i])) {
      entries.delete(key)
      entries.set(key, held)
      return held
    }
    const entry: Entry = { head, rows: [...page.data], body: Buffer.from(JSON.stringify(page), 'utf8') }
    entries.delete(key)
    entries.set(key, entry)
    for (const oldest of entries.keys()) {
      if (entries.size <= limit) break
      entries.delete(oldest)
    }
    return entry
  }
  return {
    body: (key, page) => entryFor(key, page).body,
    gzippedBody: (key, page) => {
      const entry = entryFor(key, page)
      if (entry.body.length < GZIP_MIN_BYTES) return undefined
      entry.gzipped ??= gzipSync(entry.body)
      return entry.gzipped
    },
    size: () => entries.size,
  }
}
