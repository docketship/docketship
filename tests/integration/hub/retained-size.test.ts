// #2066: how much heap the hub's thread store holds for 4,000 threads of 6 messages each, and how many full thread lists the agent link builds per agent message.
import { appendFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createMemoryThreadStore, type ThreadStore } from '../../../packages/hub/src/index.ts'
import { heapAfterGc, linkThread, mb } from '../../helpers/link-threads.js'

const THREADS = 4000

describe('hub thread store retained size (#2066)', () => {
  it('reports the heap one machine of 4,000 threads holds', async () => {
    const base = heapAfterGc()
    const store: ThreadStore = createMemoryThreadStore()
    await store.replace('m1', { bootId: 'b', lastSeq: 1, stale: false, threads: Array.from({ length: THREADS }, (_, i) => linkThread(i)) })
    for (let b = 0; b < 100; b += 1) await store.apply('m1', { seq: 2 + b, threads: Array.from({ length: 40 }, (_, k) => linkThread(k, b + 1)), removedThreadIds: [] })
    const held = heapAfterGc() - base
    const line = `#2066 hub: store of ${THREADS} threads after 100 batches ${mb(held)}`
    if (process.env.MEM_REPORT !== undefined) appendFileSync(process.env.MEM_REPORT, `${line}\n`)
    expect(held).toBeGreaterThan(0)
    expect((await store.machine('m1'))?.threads).toHaveLength(THREADS)
  }, 120_000)
})
