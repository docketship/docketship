// docketship#2633 (reqts/hub-event-derive.md rule 6): the resend loops read the pending automation records from an index the writers keep, not the whole set.
import { describe, expect, it } from 'vitest'
import type { AutomationRecord } from '../../../src/core/model.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { putAutomationRecords, readPendingAutomation } from '../../../src/state/pending-index.js'
import type { StateStore } from '../../../src/state/state-store.js'

const record = (n: number, status: 'pending' | 'sent' | 'dropped'): AutomationRecord => ({ threadId: `t${n}`, rule: 'wake', key: `k${n}`, value: null, at: '2026-11-09T00:00:00.000Z', status, commandId: `hub:c${n}` })

/** A store that counts the automation records each read returns, so a test sees how many a pass visited. */
function counting(inner: StateStore): { store: StateStore; visited: () => number; scans: () => number } {
  let visited = 0
  let scans = 0
  const store: StateStore = {
    ...inner,
    getAllRecords: async (set) => {
      const all = await inner.getAllRecords(set)
      if (set === 'automation') {
        scans += 1
        visited += Object.keys(all).length
      }
      return all
    },
    getRecords: async (set, ids) => {
      const found = await inner.getRecords(set, ids)
      if (set === 'automation') visited += Object.keys(found).length
      return found
    },
  }
  return { store, visited: () => visited, scans: () => scans }
}

describe('the pending automation index', () => {
  it('visits 3 records when the set holds 2,000 and 3 are pending', async () => {
    const inner = createMemoryStateStore()
    const records: Record<string, AutomationRecord> = {}
    for (let n = 0; n < 2000; n += 1) records[`hub:c${n}`] = record(n, n === 7 || n === 800 || n === 1999 ? 'pending' : 'sent')
    await putAutomationRecords(inner, records)
    // The first read of a store with no marker scans once and builds the index; the pass under test is a later one.
    await readPendingAutomation(inner)
    const { store, visited, scans } = counting(inner)
    const pending = await readPendingAutomation(store)
    expect(pending.map((r) => r.commandId).sort()).toEqual(['hub:c1999', 'hub:c7', 'hub:c800'])
    expect(visited()).toBe(3)
    expect(scans()).toBe(0)
  })

  it('drops a record from the index when a writer marks it sent', async () => {
    const store = createMemoryStateStore()
    await putAutomationRecords(store, { 'hub:c1': record(1, 'pending'), 'hub:c2': record(2, 'pending') })
    await putAutomationRecords(store, { 'hub:c1': record(1, 'sent') })
    expect((await readPendingAutomation(store)).map((r) => r.commandId)).toEqual(['hub:c2'])
  })

  it('builds the index once from a set an older writer filled, then reads only the index', async () => {
    const inner = createMemoryStateStore()
    await inner.putRecords('automation', { 'c1': record(1, 'pending'), 'c2': record(2, 'sent'), 'c3': record(3, 'dropped') })
    const { store, scans } = counting(inner)
    expect((await readPendingAutomation(store)).map((r) => r.commandId)).toEqual(['c1'])
    expect(scans()).toBe(1)
    await readPendingAutomation(store)
    expect(scans()).toBe(1)
  })

  it('finds a pending record an older writer saved after the marker was set, on a rescan', async () => {
    const store = createMemoryStateStore()
    await putAutomationRecords(store, { 'hub:c1': record(1, 'sent') })
    await readPendingAutomation(store)
    await store.putRecords('automation', { late: record(2, 'pending') })
    expect(await readPendingAutomation(store)).toEqual([])
    expect((await readPendingAutomation(store, { rescan: true })).map((r) => r.commandId)).toEqual(['late'])
  })

  it('skips and clears an index entry whose record is gone or no longer pending', async () => {
    const inner = createMemoryStateStore()
    await putAutomationRecords(inner, { 'hub:c1': record(1, 'pending') })
    await inner.putRecords('automation-pending', { 'hub:ghost': 1 })
    await inner.putRecords('automation', { 'hub:c1': record(1, 'sent') })
    expect(await readPendingAutomation(inner)).toEqual([])
    expect(await inner.getAllRecords('automation-pending')).toEqual({})
  })
})
