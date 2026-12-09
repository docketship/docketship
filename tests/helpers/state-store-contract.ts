import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { FENCE_EPOCH_KEY, LOG_FROM_START, LOG_ONLY_NEW, compareCursors, type StateStore } from '../../src/state/state-store.js'

/**
 * Runs every behavior a `StateStore` backend must provide against `make()`. A new backend is done when it passes this suite.
 * With `skip`, the cases register as skipped and `make` is never called (a backend whose database is not configured).
 */
export function describeStateStoreContract(name: string, make: () => StateStore, opts: { skip?: boolean } = {}): void {
  describe(`StateStore contract (${name})`, () => {
    const skip = opts.skip === true
    const store = skip ? (null as unknown as StateStore) : make()
    const it_ = skip ? it.skip : it
    const written: string[] = []
    const key = (label: string) => {
      const k = `${label}:${randomUUID()}`
      written.push(k)
      return k
    }

    afterAll(async () => {
      if (skip) return
      for (const k of written) await store.delete(k)
      await store.delete(FENCE_EPOCH_KEY)
      await store.close()
    })

    it_('returns undefined for a key that was never set', async () => {
      expect(await store.get(key('missing'))).toBeUndefined()
    })

    it_('returns the JSON value that set saved, and a later set replaces it', async () => {
      const k = key('value')
      await store.set(k, { queue: [{ key: 'story:a/b#1', n: 1 }] })
      expect(await store.get(k)).toEqual({ queue: [{ key: 'story:a/b#1', n: 1 }] })
      await store.set(k, [])
      expect(await store.get(k)).toEqual([])
    })

    it_('keeps null and false as saved values, distinct from a missing key', async () => {
      const k = key('falsy')
      await store.set(k, null)
      expect(await store.get(k)).toBeNull()
      await store.set(k, false)
      expect(await store.get(k)).toBe(false)
    })

    it_('delete reports whether the key existed and removes it', async () => {
      const k = key('delete')
      await store.set(k, 1)
      expect(await store.delete(k)).toBe(true)
      expect(await store.get(k)).toBeUndefined()
      expect(await store.delete(k)).toBe(false)
    })

    it_('setIfAbsent lets exactly one of two concurrent claimers win', async () => {
      const k = key('claim')
      const results = await Promise.all([store.setIfAbsent(k, 'bridge-a'), store.setIfAbsent(k, 'bridge-b')])
      expect(results.filter(Boolean)).toHaveLength(1)
      expect(await store.get(k)).toBe(results[0] ? 'bridge-a' : 'bridge-b')
    })

    it_('setIfAbsent leaves an existing value alone', async () => {
      const k = key('claim-held')
      await store.set(k, 'first')
      expect(await store.setIfAbsent(k, 'second')).toBe(false)
      expect(await store.get(k)).toBe('first')
    })

    it_('a claim with a ttl frees the key once the ttl passes', async () => {
      const k = key('claim-ttl')
      expect(await store.setIfAbsent(k, 'a', 50)).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(await store.get(k)).toBeUndefined()
      expect(await store.setIfAbsent(k, 'b', 50)).toBe(true)
    })
    it_('renewLease extends the ttl only for the holder', async () => {
      const k = key('renew')
      expect(await store.claimLease(k, 'a', 200)).toBe(true)
      expect(await store.renewLease(k, 'b', 5000)).toBe(false)
      expect(await store.renewLease(k, 'a', 5000)).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(await store.get(k)).toBe('a')
      expect(await store.renewLease(key('renew-missing'), 'a', 1000)).toBe(false)
    })

    it_('releaseLease deletes the key only for the holder', async () => {
      const k = key('release')
      await store.claimLease(k, 'a', 5000)
      expect(await store.releaseLease(k, 'b')).toBe(false)
      expect(await store.get(k)).toBe('a')
      expect(await store.releaseLease(k, 'a')).toBe(true)
      expect(await store.get(k)).toBeUndefined()
      expect(await store.releaseLease(k, 'a')).toBe(false)
    })

    it_('putRecords, getRecords and getAllRecords round-trip JSON values per field', async () => {
      const k = key('hash')
      expect(await store.getAllRecords(k)).toEqual({})
      await store.putRecords(k, {})
      expect(await store.getAllRecords(k)).toEqual({})
      await store.putRecords(k, { '1': { n: 1, title: 'a'.repeat(5000) }, '2': [1, 2], '3': null })
      await store.putRecords(k, { '2': 'two' })
      expect(await store.getRecords(k, ['1', '2', '9'])).toEqual({ '1': { n: 1, title: 'a'.repeat(5000) }, '2': 'two' })
      expect(await store.getRecords(k, [])).toEqual({})
      expect(Object.keys(await store.getAllRecords(k)).sort()).toEqual(['1', '2', '3'])
      expect((await store.getAllRecords(k))['3']).toBeNull()
    })

    it_('deleteRecords counts the fields it removed', async () => {
      const k = key('hash-del')
      await store.putRecords(k, { a: 1, b: 2, c: 3 })
      expect(await store.deleteRecords(k, ['a', 'z'])).toBe(1)
      expect(await store.deleteRecords(k, [])).toBe(0)
      expect(await store.getAllRecords(k)).toEqual({ b: 2, c: 3 })
    })

    it_('append returns cursors that readAfter replays in order from the start or after a cursor', async () => {
      const s = key('stream')
      expect(await store.lastCursor(s)).toBeNull()
      expect(await store.readAfter(s, LOG_FROM_START)).toEqual([])
      const a = await store.append(s, { n: 1 })
      const b = await store.append(s, { n: 2 }, 100)
      expect(await store.lastCursor(s)).toBe(b)
      expect(await store.readAfter(s, LOG_FROM_START)).toEqual([{ cursor: a, entry: { n: 1 } }, { cursor: b, entry: { n: 2 } }])
      expect(await store.readAfter(s, a)).toEqual([{ cursor: b, entry: { n: 2 } }])
      expect(await store.readAfter(s, LOG_FROM_START, { count: 1 })).toEqual([{ cursor: a, entry: { n: 1 } }])
      expect(await store.readAfter(s, b)).toEqual([])
    })

    it_('firstCursor is the oldest retained entry, and compareCursors orders cursors', async () => {
      const s = key('stream-first')
      expect(await store.firstCursor(s)).toBeNull()
      const a = await store.append(s, { n: 1 })
      const b = await store.append(s, { n: 2 })
      expect(await store.firstCursor(s)).toBe(a)
      expect(compareCursors(a, b)).toBeLessThan(0)
      expect(compareCursors(b, a)).toBeGreaterThan(0)
      expect(compareCursors(b, b)).toBe(0)
      expect(compareCursors(LOG_FROM_START, a)).toBeLessThan(0)
    })

    it_('a waiting readAfter wakes on a new entry, and times out empty', async () => {
      const s = key('stream-block')
      const started = Date.now()
      expect(await store.readAfter(s, LOG_ONLY_NEW, { waitMs: 100 })).toEqual([])
      expect(Date.now() - started).toBeGreaterThanOrEqual(80)
      const pending = store.readAfter(s, LOG_ONLY_NEW, { waitMs: 3000 })
      await new Promise((resolve) => setTimeout(resolve, 50))
      const id = await store.append(s, 'hello')
      expect(await pending).toEqual([{ cursor: id, entry: 'hello' }])
      expect(Date.now() - started).toBeLessThan(2000)
    })

    it_('two waiting reads on different logs each wake on their own append', async () => {
      const a = key('stream-block-a')
      const b = key('stream-block-b')
      const pendingA = store.readAfter(a, LOG_ONLY_NEW, { waitMs: 3000 })
      const pendingB = store.readAfter(b, LOG_ONLY_NEW, { waitMs: 3000 })
      await new Promise((resolve) => setTimeout(resolve, 50))
      const startedB = Date.now()
      const idB = await store.append(b, 'for-b')
      expect(await pendingB).toEqual([{ cursor: idB, entry: 'for-b' }])
      expect(Date.now() - startedB).toBeLessThan(1000)
      const idA = await store.append(a, 'for-a')
      expect(await pendingA).toEqual([{ cursor: idA, entry: 'for-a' }])
    })

    it_('claimLease lets exactly one of two concurrent holders win, and a lapsed lease is free', async () => {
      const k = key('lease')
      const results = await Promise.all([store.claimLease(k, 'a', 100), store.claimLease(k, 'b', 100)])
      expect(results.filter(Boolean)).toHaveLength(1)
      expect(await store.get(k)).toBe(results[0] ? 'a' : 'b')
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(await store.claimLease(k, 'c', 5000)).toBe(true)
      expect(await store.claimLease(k, 'a', 5000)).toBe(false)
    })

    it_('claimFenced grants exactly one of two concurrent claimers an epoch, and a later grant gets a higher epoch', async () => {
      const k = key('fenced')
      const results = await Promise.all([store.claimFenced(k, 'a', 100), store.claimFenced(k, 'b', 100)])
      const granted = results.filter((epoch): epoch is number => epoch !== null)
      expect(granted).toHaveLength(1)
      expect(await store.get(k)).toEqual({ holder: results[0] === null ? 'b' : 'a', epoch: granted[0], at: expect.any(Number) })
      await new Promise((resolve) => setTimeout(resolve, 200))
      const next = await store.claimFenced(k, 'c', 5000)
      expect(next).toBeGreaterThan(granted[0]!)
      expect(await store.claimFenced(k, 'a', 5000)).toBeNull()
    })

    it_('writeFenced and releaseFenced reject a stale epoch and leave the newer claim alone', async () => {
      const k = key('fenced-write')
      const stale = await store.claimFenced(k, 'a', 100)
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(await store.writeFenced(k, stale!, { done: true }, 5000)).toBe(false)
      const current = await store.claimFenced(k, 'b', 5000)
      expect(await store.writeFenced(k, stale!, { done: true }, 5000)).toBe(false)
      expect(await store.releaseFenced(k, stale!)).toBe(false)
      expect(await store.get(k)).toEqual({ holder: 'b', epoch: current, at: expect.any(Number) })
      expect(await store.writeFenced(k, current!, { done: true }, 5000)).toBe(true)
      expect(await store.get(k)).toEqual({ holder: 'b', epoch: current, at: expect.any(Number), state: { done: true } })
      expect(await store.releaseFenced(k, current!)).toBe(true)
      expect(await store.get(k)).toBeUndefined()
    })

    it_('writeFenced resets the claim expiry to its ttl', async () => {
      const k = key('fenced-ttl')
      const epoch = await store.claimFenced(k, 'a', 150)
      expect(await store.writeFenced(k, epoch!, 'kept', 5000)).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 250))
      expect(await store.get(k)).toEqual({ holder: 'a', epoch, at: expect.any(Number), state: 'kept' })
    })

    it_('inventory names each live key with the time it has left, each record set and each log', async () => {
      const plain = key('inv-plain')
      const lease = key('inv-lease')
      const gone = key('inv-gone')
      const expired = key('inv-expired')
      const set = key('inv-set')
      const emptied = key('inv-emptied')
      const log = key('inv-log')
      await store.set(plain, 1)
      expect(await store.claimLease(lease, 'holder', 60_000)).toBe(true)
      await store.set(gone, 1)
      await store.delete(gone)
      expect(await store.setIfAbsent(expired, 1, 30)).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 80))
      await store.putRecords(set, { a: 1 })
      await store.putRecords(emptied, { a: 1 })
      await store.deleteRecords(emptied, ['a'])
      await store.append(log, { n: 1 })

      const found = await store.inventory()
      expect(found.keys).toContainEqual({ key: plain, ttlMs: null })
      const leased = found.keys.find((entry) => entry.key === lease)
      expect(leased?.ttlMs).toBeGreaterThan(0)
      expect(leased?.ttlMs).toBeLessThanOrEqual(60_000)
      const names = found.keys.map((entry) => entry.key)
      expect(names).not.toContain(gone)
      expect(names).not.toContain(expired)
      expect(found.sets).toContain(set)
      expect(found.sets).not.toContain(emptied)
      expect(found.logs).toContain(log)
      // Each kind lists its own names only: a record set is not a key, and a log is not a record set.
      expect(names).not.toContain(set)
      expect(names).not.toContain(log)
      expect(found.sets).not.toContain(log)
      expect(found.logs).not.toContain(set)
    })

    it_('traffic counts bytes sent and received, and only grows', async () => {
      const k = key('traffic')
      const r = key('traffic-set')
      const s = key('traffic-log')
      const start = store.traffic()
      expect(start.sentBytes).toBeGreaterThanOrEqual(0)
      expect(start.receivedBytes).toBeGreaterThanOrEqual(0)
      await store.set(k, { text: 'x'.repeat(200) })
      const afterSet = store.traffic()
      expect(afterSet.sentBytes).toBeGreaterThan(start.sentBytes)
      expect(afterSet.receivedBytes).toBe(start.receivedBytes)
      await store.get(k)
      const afterGet = store.traffic()
      expect(afterGet.receivedBytes).toBeGreaterThan(afterSet.receivedBytes)
      expect(afterGet.sentBytes).toBe(afterSet.sentBytes)
      await store.putRecords(r, { a: { text: 'y'.repeat(200) } })
      expect(store.traffic().sentBytes).toBeGreaterThan(afterGet.sentBytes)
      const beforeRecords = store.traffic().receivedBytes
      await store.getRecords(r, ['a'])
      expect(store.traffic().receivedBytes).toBeGreaterThan(beforeRecords)
      const beforeLog = store.traffic()
      await store.append(s, { n: 1 })
      expect(store.traffic().sentBytes).toBeGreaterThan(beforeLog.sentBytes)
      await store.readAfter(s, LOG_FROM_START)
      expect(store.traffic().receivedBytes).toBeGreaterThan(beforeLog.receivedBytes)
    })
  })
}
