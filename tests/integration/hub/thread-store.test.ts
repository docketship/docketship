// The ThreadStore port over the in-memory implementation and over a StateStore, with a restart that reads the threads back.
import { describe, expect, it } from 'vitest'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createMemoryThreadStore, createStateThreadStore, type ThreadStore } from '../../../packages/hub/src/index.ts'
import { heapAfterGc, linkThread } from '../../helpers/link-threads.js'

const T = '2026-10-09T11:00:00.000Z'
const thread = (threadId: string) => ({
  threadId, title: threadId, projectId: 'p', createdAt: T, updatedAt: T, settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null,
  parentThreadId: null, runs: [], messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null,
})

const stores: Array<[string, () => ThreadStore]> = [
  ['memory', () => createMemoryThreadStore()],
  ['state store', () => createStateThreadStore(createMemoryStateStore())],
]

describe.each(stores)('ThreadStore over %s', (_name, make) => {
  it('replaces, applies changes, finds by id across machines', async () => {
    const store = make()
    expect(await store.machine('m1')).toBeUndefined()
    await store.replace('m1', { bootId: 'b', lastSeq: 1, stale: false, threads: [thread('a'), thread('b')] })
    await store.replace('m2', { bootId: 'c', lastSeq: 1, stale: true, threads: [thread('b')] })
    await store.apply('m1', { seq: 2, threads: [{ ...thread('a'), title: 'renamed' }, thread('c')], removedThreadIds: ['b'] })
    const m1 = await store.machine('m1')
    expect(m1?.lastSeq).toBe(2)
    expect(m1?.threads.map((t) => t.threadId).sort()).toEqual(['a', 'c'])
    expect(m1?.threads.find((t) => t.threadId === 'a')?.title).toBe('renamed')
    expect((await store.all()).map((t) => `${t.machineId}:${t.threadId}:${t.stale}`).sort()).toEqual(['m1:a:false', 'm1:c:false', 'm2:b:true'])
    expect((await store.findAll('b')).map((t) => t.machineId)).toEqual(['m2'])
    expect(await store.findAll('zzz')).toEqual([])
    await store.replace('m1', { bootId: 'b', lastSeq: 5, stale: false, threads: [thread('z')] })
    expect((await store.machine('m1'))?.threads.map((t) => t.threadId)).toEqual(['z'])
  })
})

describe('state-store ThreadStore', () => {
  it('a second instance over the same StateStore reads the held threads back', async () => {
    const state = createMemoryStateStore()
    await createStateThreadStore(state).replace('m1', { bootId: 'b', lastSeq: 7, stale: false, threads: [thread('a')] })
    const again = createStateThreadStore(state)
    expect(await again.machine('m1')).toMatchObject({ bootId: 'b', lastSeq: 7, stale: false })
    expect((await again.all()).map((t) => t.threadId)).toEqual(['a'])
  })
})

// docketship#3014, #5127: the Redis-only decoding cases of this file left with the Redis backend; the held-copy case holds on any store.
describe('ThreadStore held copies', () => {
  // docketship#3014: the store kept `{ ...thread, machineId, stale }` for every thread beside the record (about 1 MB for the live hub's 4,743 threads).
  // The copy lives for the read that asked for it; a reader that keeps the list keeps the copies, and nothing else does.
  // A byte count of the retained heap moves by tens of KB between runs (#3060), so the test counts the copies a collection frees: a copy the store held would survive it.
  it('retains no held copy of a thread once the reader drops the list: none of 1,500 held threads survives a collection', async () => {
    const state = createMemoryStateStore()
    const store = createStateThreadStore(state)
    await store.replace('m1', { bootId: 'b', lastSeq: 1, stale: false, threads: Array.from({ length: 1500 }, (_, i) => linkThread(i)) })
    const read = async (): Promise<WeakRef<object>[]> => {
      const held = await store.all()
      expect(held).toHaveLength(1500)
      expect(held[0]).toMatchObject({ machineId: 'm1', stale: false })
      return held.map((thread) => new WeakRef(thread))
    }
    const refs = await read()
    // A WeakRef keeps its target until the end of the job that made it.
    await new Promise((resolve) => setImmediate(resolve))
    heapAfterGc()
    expect(refs.filter((ref) => ref.deref() !== undefined)).toHaveLength(0)
  })
})
