// #2812: `copyState` writes every key, record set and log of one state store into another, so the hub can boot on a `sqlite:` store. Two memory stores stand in for
// memory and SQLite; the contract suite (state-store.test.ts) holds each real backend to the same `inventory` the copy reads.
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { copyState } from '../../../src/state/state-copy.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { createSqliteStateStore } from '../../../src/state/sqlite-state-store.ts'
import { FENCE_EPOCH_KEY, LOG_FROM_START, type StateStore } from '../../../src/state/state-store.ts'
import { tmpDir } from '../../helpers/tmp.ts'

/** Everything `store` holds, by name: keys (value only), record sets and logs (entries in order). */
async function dump(store: StateStore): Promise<{ keys: Record<string, unknown>; sets: Record<string, Record<string, unknown>>; logs: Record<string, unknown[]> }> {
  const found = await store.inventory()
  const keys: Record<string, unknown> = {}
  for (const { key } of found.keys) keys[key] = await store.get(key)
  const sets: Record<string, Record<string, unknown>> = {}
  for (const set of found.sets) sets[set] = await store.getAllRecords(set)
  const logs: Record<string, unknown[]> = {}
  for (const log of found.logs) logs[log] = (await store.readAfter(log, LOG_FROM_START)).map((item) => item.entry)
  return { keys, sets, logs }
}

/** `store` with a count of every call that writes. */
function counted(store: StateStore): { store: StateStore; writes: () => string[] } {
  const calls: string[] = []
  const watch = <A extends unknown[], R>(name: string, call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    calls.push(`${name}:${String(args[0])}`)
    return call(...args)
  }
  return {
    store: { ...store, set: watch('set', store.set), setIfAbsent: watch('setIfAbsent', store.setIfAbsent), putRecords: watch('putRecords', store.putRecords), append: watch('append', store.append), deleteRecords: watch('deleteRecords', store.deleteRecords), delete: watch('delete', store.delete) },
    writes: () => calls,
  }
}

async function seeded(now: () => number = Date.now): Promise<StateStore> {
  const source = createMemoryStateStore(now)
  await source.set('prefs:disabled-repos', ['acme/old'])
  await source.set('nothing', null)
  await source.claimLease('relay:owner', 'alpha', 60_000)
  await source.claimFenced('effect:story:Acme/App#7:launch:press:1', 'hub', 60_000)
  await source.putRecords('adopted', { 'thr-1': { threadId: 'thr-1', at: '2026-11-01T00:00:00.000Z' } })
  await source.putRecords('launch', { 'story:Acme/App#7': { threadId: 'thr-9', nested: { a: [1, 2, { b: null }] } }, 'story:Acme/App#8': { threadId: 'thr-10' } })
  await source.putRecords('hub:thread-records', { 'm1/thr-1': { x: 1 } })
  await source.append('ledger:changes', { set: 'automation', id: 'cmd-1' })
  await source.append('ledger:changes', { set: 'launch', id: 'story:Acme/App#7' })
  // The prefs log repeats the same entry on purpose: each write of one key appends `{ key }` again.
  for (let n = 0; n < 3; n++) await source.append('prefs:changes', { key: 'prefs:disabled-repos' })
  return source
}

describe('copyState (#2812)', () => {
  it('writes each key, record set and log of the source into the target with equal contents', async () => {
    const source = await seeded()
    const target = createMemoryStateStore()
    const report = await copyState(source, target)
    expect(await dump(target)).toEqual(await dump(source))
    expect(report).toMatchObject({ keys: 5, sets: 3, logs: 2, records: 4, entries: 5, written: { keys: 5, records: 4, entries: 5 } })
    expect((await target.get(FENCE_EPOCH_KEY)) as number).toBe(1)
  })

  it('changes nothing on a second run', async () => {
    const source = await seeded()
    const target = createMemoryStateStore()
    await copyState(source, target)
    const before = await dump(target)
    const second = counted(target)
    const report = await copyState(source, second.store)
    expect(second.writes()).toEqual([])
    expect(report.written).toEqual({ keys: 0, records: 0, entries: 0 })
    expect(await dump(target)).toEqual(before)
  })

  it('writes only what changed in the source since the last run', async () => {
    const source = await seeded()
    const target = createMemoryStateStore()
    await copyState(source, target)
    await source.set('prefs:disabled-repos', ['acme/old', 'acme/new'])
    await source.putRecords('launch', { 'story:Acme/App#8': { threadId: 'thr-11' } })
    await source.append('ledger:changes', { set: 'launch', id: 'story:Acme/App#8' })
    const next = counted(target)
    const report = await copyState(source, next.store)
    expect(next.writes()).toEqual(['set:prefs:disabled-repos', 'putRecords:launch', 'append:ledger:changes'])
    expect(report.written).toEqual({ keys: 1, records: 1, entries: 1 })
    expect(await dump(target)).toEqual(await dump(source))
  })

  it('appends only the entries a log gained, after the source trimmed its oldest ones', async () => {
    const source = createMemoryStateStore()
    const target = createMemoryStateStore()
    for (let n = 1; n <= 3; n++) await source.append('feed', { n })
    await copyState(source, target)
    for (let n = 4; n <= 5; n++) await source.append('feed', { n }, 3)
    const report = await copyState(source, target)
    expect(report.written.entries).toBe(2)
    expect((await target.readAfter('feed', LOG_FROM_START)).map((item) => item.entry)).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }])
  })

  it('appends a repeated entry only as many times as the source gained it', async () => {
    const source = await seeded()
    const target = createMemoryStateStore()
    await copyState(source, target)
    await source.append('prefs:changes', { key: 'prefs:disabled-repos' })
    const report = await copyState(source, target)
    expect(report.written.entries).toBe(1)
    expect((await target.readAfter('prefs:changes', LOG_FROM_START)).length).toBe(4)
  })

  it('copies an expiring key with the time it has left, and leaves a live one in the target alone', async () => {
    let clock = 1_000_000
    const source = await seeded(() => clock)
    const target = createMemoryStateStore(() => clock)
    clock += 20_000
    await copyState(source, target)
    const lease = (await target.inventory()).keys.find((entry) => entry.key === 'relay:owner')
    expect(lease?.ttlMs).toBe(40_000)
    expect(await target.get('relay:owner')).toBe('alpha')
    // The target's lease is now held by someone else; a later run does not take it back.
    await target.releaseLease('relay:owner', 'alpha')
    await target.claimLease('relay:owner', 'beta', 60_000)
    await copyState(source, target)
    expect(await target.get('relay:owner')).toBe('beta')
  })

  it('never lowers the fence counter of a target that has granted a higher epoch', async () => {
    const source = createMemoryStateStore()
    const target = createMemoryStateStore()
    await source.claimFenced('a', 'x', 60_000)
    for (let n = 0; n < 10; n++) await target.claimFenced(`t${n}`, 'y', 60_000)
    await copyState(source, target)
    expect(await target.get(FENCE_EPOCH_KEY)).toBe(10)
    await source.releaseFenced('a', 1)
    for (let n = 0; n < 12; n++) await source.claimFenced(`s${n}`, 'x', 60_000)
    await copyState(source, target)
    expect(await target.get(FENCE_EPOCH_KEY)).toBe(13)
  })

  it('skips a key that expired between the listing and the read', async () => {
    let clock = 0
    const source = createMemoryStateStore(() => clock)
    await source.claimLease('short', 'a', 100)
    const real = source.inventory
    // The listing names the lease while it is alive; the clock then passes its expiry before the copy reads it.
    source.inventory = async () => {
      const found = await real()
      clock = 500
      return found
    }
    const target = createMemoryStateStore()
    const report = await copyState(source, target)
    expect(report.written.keys).toBe(0)
    expect(await target.get('short')).toBeUndefined()
  })

  it('copies an empty store as an empty store', async () => {
    const target = createMemoryStateStore()
    const report = await copyState(createMemoryStateStore(), target)
    expect(report).toEqual({ keys: 0, sets: 0, logs: 0, records: 0, entries: 0, written: { keys: 0, records: 0, entries: 0 } })
    expect(await dump(target)).toEqual({ keys: {}, sets: {}, logs: {} })
  })

  it('copies a record set larger than one write batch', async () => {
    const source = createMemoryStateStore()
    const records = Object.fromEntries(Array.from({ length: 1234 }, (_, n) => [`id-${n}`, { n }]))
    await source.putRecords('big', records)
    const target = createMemoryStateStore()
    const report = await copyState(source, target)
    expect(report.written.records).toBe(1234)
    expect(await target.getAllRecords('big')).toEqual(records)
  })

  it('copies a log longer than one read page', async () => {
    const source = createMemoryStateStore()
    for (let n = 0; n < 2500; n++) await source.append('long', { n })
    const target = createMemoryStateStore()
    const report = await copyState(source, target)
    expect(report.written.entries).toBe(2500)
    expect((await target.readAfter('long', LOG_FROM_START)).map((item) => item.entry)).toEqual(Array.from({ length: 2500 }, (_, n) => ({ n })))
  })
})

// The production pair: one SQLite file into another. Moves a store to a new path with its keys, record sets, logs and a live lease.
describe('copyState between two SQLite files (#2812, #5127)', () => {
  it('carries every key, record set and log, keeps a lease live, and a second run writes nothing', async () => {
    const first = createSqliteStateStore({ path: join(tmpDir('state-copy-from-'), 'state.sqlite') })
    const second = createSqliteStateStore({ path: join(tmpDir('state-copy-to-'), 'state.sqlite') })
    try {
      const source = await seeded()
      await copyState(source, first)
      const copied = await copyState(first, second)
      expect(copied.written).toEqual({ keys: 5, records: 4, entries: 5 })
      expect(await dump(second)).toEqual(await dump(first))
      const lease = (await second.inventory()).keys.find((entry) => entry.key === 'relay:owner')
      expect(lease?.ttlMs).toBeGreaterThan(0)
      expect(lease?.ttlMs).toBeLessThanOrEqual(60_000)
      expect((await copyState(first, second)).written).toEqual({ keys: 0, records: 0, entries: 0 })
    } finally {
      await first.close()
      await second.close()
    }
  })
})
