// docketship#2935: `bind` remembers its last results for the runners of one pass. The memo kept four passes of thread objects alive (2.4 MB of the live hub's heap);
// it now keeps a result only while a caller holds that result.
import { describe, expect, it } from 'vitest'
import type { LedgerSnapshot, ThreadFacts } from '../../../src/core/model.js'
import { bind, threadIdFor } from '../../../src/core/work.js'
import { heapAfterGc } from '../../helpers/link-threads.js'

const ledger: LedgerSnapshot = { launches: [], adopted: {}, automation: [] } as unknown as LedgerSnapshot

/** 2,000 threads with a 1 KB message each, every object new, so each retained pass is about 1.8 MB (7.2 MB for four, measured by holding all four). */
const pass = (n: number): ThreadFacts[] => Array.from({ length: 2000 }, (_, i) => ({
  threadId: threadIdFor(`story:o/r#${i % 50}`, `u-${n}-${i}`), createdAt: '2026-11-10T12:00:00.000Z', updatedAt: '2026-11-10T12:00:00.000Z', settledAt: null, archivedAt: null, deletedAt: null,
  lastVisitedAt: null, branch: null, relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [],
  messages: [{ id: `m-${n}-${i}`, role: 'assistant', createdAt: '2026-11-10T12:00:00.000Z', text: `${n} ${i} `.padEnd(1000, 'lorem ipsum '), streaming: false, createdBy: null }],
  openUserInput: null, subagents: [],
}) as ThreadFacts)

describe('bind memo retention (#2935)', () => {
  it('retains under 1.5 MB after four passes over 2,000 distinct threads each, once no caller holds a result', async () => {
    const before = heapAfterGc()
    for (let n = 0; n < 4; n += 1) expect(bind(pass(n), ledger).size).toBe(50)
    // A weak reference's target is kept to the end of the job that made it, so the collection runs in a later one.
    await new Promise((resolve) => setTimeout(resolve, 5))
    const retained = heapAfterGc() - before
    // #3060: with no caller holding a result the read is a steady 950,344 bytes alone and 1,001,016 on CI run 42957641176 (a full suite in one worker), so the old 1 MB limit sat 50 KB above the floor.
    // 1.5 MB keeps 500 KB over that floor and stays under a single retained pass (1.8 MB).
    expect(retained).toBeLessThan(1_500_000)
  })

  it('still returns one result to every caller of a pass while one holds it', () => {
    const threads = pass(9)
    const held = bind(threads, ledger)
    expect(bind([...threads], ledger)).toBe(held)
  })
})
