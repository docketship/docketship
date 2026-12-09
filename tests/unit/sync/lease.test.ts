import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createSqliteStateStore } from '../../../src/state/sqlite-state-store.js'
import { tmpDir } from '../../helpers/tmp.js'
import type { StateStore } from '../../../src/state/state-store.js'
import { createSyncLease, holderId } from '../../../packages/core/src/lease.js'

const cases: Array<{ name: string; make: () => StateStore; ttlMs: number; skip?: boolean }> = [
  { name: 'memory', make: () => createMemoryStateStore(), ttlMs: 200 },
  { name: 'sqlite', make: () => createSqliteStateStore({ path: join(tmpDir('sync-lease-'), 'state.db') }), ttlMs: 200 },
]

describe.each(cases)('sync lease ($name)', ({ make, ttlMs, skip }) => {
  const store = skip === true ? (null as unknown as StateStore) : make()
  const it_ = skip === true ? it.skip : it
  const keys: string[] = []
  const newKey = () => {
    const k = `sync:lease:${randomUUID()}`
    keys.push(k)
    return k
  }
  afterAll(async () => {
    if (skip === true) return
    for (const k of keys) await store.delete(k)
    await store.delete('sync:status')
    await store.close()
  })

  it_('of two leases on one key exactly one acquires, and the loser cannot renew', async () => {
    const key = newKey()
    const a = createSyncLease({ store, key, holder: 'a', ttlMs: 5000 })
    const b = createSyncLease({ store, key, holder: 'b', ttlMs: 5000 })
    expect(a.holder).toBe('a')
    const results = await Promise.all([a.tryAcquire(), b.tryAcquire()])
    expect(results.filter(Boolean)).toHaveLength(1)
    const [winner, loser] = results[0] ? [a, b] : [b, a]
    expect(await winner.renew()).toBe(true)
    expect(await loser.renew()).toBe(false)
  })

  it_('the other lease acquires after release', async () => {
    const key = newKey()
    const a = createSyncLease({ store, key, holder: 'a', ttlMs: 5000 })
    const b = createSyncLease({ store, key, holder: 'b', ttlMs: 5000 })
    expect(await a.tryAcquire()).toBe(true)
    expect([await a.holds(), await b.holds()]).toEqual([true, false])
    expect(await b.release()).toBe(false)
    expect(await b.tryAcquire()).toBe(false)
    expect(await a.release()).toBe(true)
    expect(await a.holds()).toBe(false)
    expect(await b.tryAcquire()).toBe(true)
    expect(await b.holds()).toBe(true)
  })

  it_('the other lease acquires after the ttl expires without a renew', async () => {
    const key = newKey()
    const a = createSyncLease({ store, key, holder: 'a', ttlMs })
    const b = createSyncLease({ store, key, holder: 'b', ttlMs })
    expect(await a.tryAcquire()).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, ttlMs + 150))
    expect(await a.renew()).toBe(false)
    expect(await b.tryAcquire()).toBe(true)
  })

})

describe('holderId', () => {
  it('is host:pid:uuid and differs per call', () => {
    expect(holderId()).toMatch(/^.+:\d+:[0-9a-f-]{36}$/)
    expect(holderId()).not.toBe(holderId())
  })
})
