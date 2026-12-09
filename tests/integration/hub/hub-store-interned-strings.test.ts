// docketship#3146: the hub reads its held threads (`--threads-from-store`) and its shared-ledger launches (`--ledger-from-store`) from the SQLite hub store, which `JSON.parse`s each row on its own.
// #3013 pooled the strings of the Redis store's decode only, so a project id on 13 threads or a thread id in a launch and its automation records stayed one heap string per record.
// The hub store now pools the short strings of every row it hands out; `internStrings: false` turns it off.
import { describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import { heapAfterGc } from '../../helpers/link-threads.js'
import { tmpDir } from '../../helpers/tmp.ts'
import { join } from 'node:path'

const MACHINES = 4
const THREADS_PER_MACHINE = 1_250
const threadId = (i: number) => `thread-${String(i).padStart(6, '0')}-aaaaaaaaaaaaaaaaaaaaaaaa`
const projectId = (i: number) => `project-${String(i % 20).padStart(3, '0')}-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`
const worktreePath = (i: number) => `/Users/owner/.t3/worktrees/docketship/t3-${String(i % 300).padStart(4, '0')}-cccccccccccccccccccc`

const seeded = (path: string): void => {
  const store = openHubStore({ path })
  const total = MACHINES * THREADS_PER_MACHINE
  store.upsert(
    'threads',
    Array.from({ length: total }, (_, i) => ({ machine: `machine-${i % MACHINES}`, threadId: threadId(i), data: { threadId: threadId(i), title: `story ${i}: a thread title that is its own string`, projectId: projectId(i), worktreePath: worktreePath(i) } })),
  )
  store.upsert(
    'ledger',
    Array.from({ length: total }, (_, i) => ({ id: `launch:l${i}`, threadId: threadId(i), subject: `o/r#${i}`, rule: 'start', status: 'done', data: { threadId: threadId(i), commandId: `cmd-${String(i).padStart(6, '0')}-dddddddddddddddddddddddd`, kind: 'start', n: i } })),
  )
  store.upsert(
    'ledger',
    Array.from({ length: total }, (_, i) => ({ id: `automation:a${i}`, threadId: threadId(i), subject: `o/r#${i}`, rule: 'settle', status: 'done', data: { threadId: threadId(i), commandId: `cmd-${String(i).padStart(6, '0')}-dddddddddddddddddddddddd`, at: i } })),
  )
  store.close()
}

/** The reads the hub's held threads and shared ledger make, one per list. */
const reads: Array<(store: HubStore) => unknown> = [
  ...Array.from({ length: MACHINES }, (_, m) => (store: HubStore) => store.listMachine(`machine-${m}`)),
  (store) => store.listLedger('launch:'),
  (store) => store.listLedger('automation:'),
]
const read = (store: HubStore): unknown[] => reads.map((one) => one(store))

describe('the hub store pools the strings of the rows it reads (#3146)', () => {
  it('hands out the same data with and without the pool', () => {
    const path = join(tmpDir('hub-store-interned-'), 'hub.sqlite')
    seeded(path)
    const plain = openHubStore({ path, internStrings: false })
    const pooled = openHubStore({ path })
    expect(read(pooled)).toEqual(read(plain))
    plain.close()
    pooled.close()
  })

  const retained = async (path: string, internStrings: boolean): Promise<number> => {
    // Let earlier runs' garbage go before the baseline, so a collection mid-run does not read as a saving or a cost.
    for (let settle = 0; settle < 3; settle += 1) {
      heapAfterGc()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const store = openHubStore({ path, internStrings })
    const before = heapAfterGc()
    // The hub reads each list at its own time and its heap goes through many collections; a collection between reads makes the reads' strings old, as it does there.
    const held: unknown[] = []
    for (const one of reads) {
      held.push(one(store))
      heapAfterGc()
    }
    const heap = heapAfterGc() - before
    expect((held[0] as unknown[]).length).toBe(THREADS_PER_MACHINE)
    store.close()
    return heap
  }

  it('retains at least 1 MB less heap for held threads and ledger launches that repeat their ids across records', async () => {
    const path = join(tmpDir('hub-store-interned-'), 'hub.sqlite')
    seeded(path)
    const plain = await retained(path, false)
    const pooled = await retained(path, true)
    expect(plain - pooled).toBeGreaterThan(1_000_000)
  })
})
