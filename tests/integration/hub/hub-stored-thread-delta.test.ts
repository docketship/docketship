// #3586: the hub read every machine's threads from SQLite again after any thread write. On the production hub that was 5,468 threads (24 MB of JSON) decoded, string-pooled and
// schema-parsed about twice a second while threads ran, 22.9 s of 48.5 s of main-thread CPU in a 5-minute profile. A read after a write now decodes only the rows the store's change log names
// since the last read, and every unchanged thread keeps the object the last read returned, so a per-thread cache keyed on it (`rows-service.ts` `threadFactsOf`) still hits.
// A real in-memory SQLite store and a memory state store; no test spawns `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentLinkThread } from '@docketship/contracts'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { createHubThreadStore } from '../../../packages/hub/src/hub-thread-store.ts'
import { createStateThreadStore } from '../../../packages/hub/src/thread-store.ts'
import { linkThread } from '../../helpers/link-threads.ts'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

/** The hub store with a count of the thread rows each read decodes: whole-machine lists, single threads and change-log pages. */
function countingStore(inner: HubStore): { store: HubStore; decoded: () => number; reset: () => void } {
  let rows = 0
  const store: HubStore = {
    ...inner,
    listMachine(machine) {
      const out = inner.listMachine(machine)
      rows += out.length
      return out
    },
    machineThread(machine, threadId) {
      const out = inner.machineThread(machine, threadId)
      if (out !== undefined) rows += 1
      return out
    },
    changedSince(kind, cursor, limit) {
      const page = inner.changedSince(kind, cursor, limit)
      if (kind === 'threads') rows += page.items.filter((item) => !item.deleted).length
      return page
    },
  }
  return { store, decoded: () => rows, reset: () => void (rows = 0) }
}

async function seeded(perMachine: { m1: number; m2: number }) {
  const state = createMemoryStateStore()
  const hubStore = openHubStore({ path: ':memory:' })
  cleanups.push(() => hubStore.close())
  const base = createStateThreadStore(state)
  await base.replace('m1', { bootId: 'b1', lastSeq: 1, stale: false, threads: [] })
  await base.replace('m2', { bootId: 'b2', lastSeq: 1, stale: false, threads: [] })
  hubStore.upsert('threads', Array.from({ length: perMachine.m1 }, (_, i) => ({ machine: 'm1', threadId: `thr-${i}`, data: linkThread(i) })))
  hubStore.upsert('threads', Array.from({ length: perMachine.m2 }, (_, i) => ({ machine: 'm2', threadId: `thr-${1000 + i}`, data: linkThread(1000 + i) })))
  const counting = countingStore(hubStore)
  const store = createHubThreadStore(state, counting.store, () => undefined)
  /** What a reader that never read before lists over the same stores. */
  const fresh = (): Promise<unknown> => createHubThreadStore(state, hubStore, () => undefined).all()
  return { base, hubStore, store, counting, fresh }
}

const edited = (index: number, version: number): AgentLinkThread => ({ ...linkThread(index, version), title: `Thread ${index} edited ${version}` })

describe('the hub reads only the threads that moved since its last read (#3586)', () => {
  it('decodes the one thread a write changed, and keeps every other thread object', async () => {
    const { store, counting, fresh } = await seeded({ m1: 300, m2: 200 })
    const first = await store.all()
    expect(first).toHaveLength(500)
    counting.reset()

    await store.apply('m1', { seq: 2, threads: [edited(7, 1)], removedThreadIds: [] })
    const after = await store.all()

    expect(counting.decoded()).toBe(1)
    expect(after).toEqual(await fresh())
    expect(after.find((thread) => thread.threadId === 'thr-7')?.title).toBe('Thread 7 edited 1')
    const kept = after.filter((thread, i) => thread === first[i])
    expect(kept).toHaveLength(499)
  })

  it('returns the same list for a read after a write that changed no thread', async () => {
    const { store, counting } = await seeded({ m1: 50, m2: 50 })
    const first = await store.all()
    counting.reset()
    // A seq-only change moves the version and writes no thread row.
    await store.apply('m2', { seq: 3, threads: [], removedThreadIds: [] })
    await store.setDisconnected('m1', null)
    expect(await store.all()).toBe(first)
    expect(counting.decoded()).toBe(0)
  })

  it('lists what a fresh read lists after adds, removals, a stale machine, a forgotten machine and a write that went to SQLite alone', async () => {
    const { hubStore, store, fresh } = await seeded({ m1: 40, m2: 30 })
    await store.all()

    await store.apply('m1', { seq: 2, threads: [linkThread(500), edited(3, 2)], removedThreadIds: ['thr-4', 'thr-9'] })
    expect(await store.all()).toEqual(await fresh())

    await store.setDisconnected('m2', 1_000)
    const stale = await store.all()
    expect(stale.filter((thread) => thread.machineId === 'm2').every((thread) => thread.stale)).toBe(true)
    expect(stale).toEqual(await fresh())

    // A repair (the store comparison) writes SQLite directly; the next read after any version move picks it up.
    hubStore.upsert('threads', [{ machine: 'm1', threadId: 'thr-12', data: edited(12, 5) }])
    hubStore.remove('threads', [{ machine: 'm1', threadId: 'thr-13' }])
    await store.apply('m2', { seq: 4, threads: [], removedThreadIds: [] })
    expect(await store.all()).toEqual(await fresh())

    await store.forget('m2')
    const left = await store.all()
    expect(left.every((thread) => thread.machineId === 'm1')).toBe(true)
    expect(left).toEqual(await fresh())

    await store.replace('m2', { bootId: 'b3', lastSeq: 1, stale: true, threads: [linkThread(2000)] })
    expect(await store.all()).toEqual(await fresh())
    expect(await store.findAll('thr-2000')).toMatchObject([{ machineId: 'm2', stale: true }])
  })

  it('reads a machine the state store learns after the first read', async () => {
    const { hubStore, store, fresh } = await seeded({ m1: 5, m2: 0 })
    await store.all()
    hubStore.upsert('threads', [{ machine: 'm3', threadId: 'thr-3000', data: linkThread(3000) }])
    await store.retain('m3', { bootId: 'b', lastSeq: 1, stale: false })
    const read = await store.all()
    expect(read.map((thread) => thread.machineId)).toContain('m3')
    expect(read).toEqual(await fresh())
  })
})

