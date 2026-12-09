// docketship#2935: after a full rebind the index kept the generation it replaced (a closure over the old maps) until the next sync, so an idle hub held two generations of every thread's subjects.
// The index now keeps only the answers that changed.
import { describe, expect, it } from 'vitest'
import type { LedgerSnapshot, ThreadFacts } from '../../src/core/model.ts'
import { createThreadBinding } from '../../packages/hub/src/thread-binding.ts'
import { heapAfterGc } from '../helpers/link-threads.js'

const T = '2026-11-10T12:00:00.000Z'
const ledger: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation: [] }
/** 3,000 threads, each bound to its own PR subject (a 100-character repo name makes each subject about 130 bytes). */
const threads = (): ThreadFacts[] => Array.from({ length: 3000 }, (_, i) => ({
  threadId: `thread-${i}`, createdAt: T, updatedAt: T, settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null, relationshipToParent: null, parentThreadId: null,
  pullRequests: [{ repo: `acme/${'r'.repeat(100)}`, number: i, source: 'manual' as const }], runs: [], messages: [], openUserInput: null, subagents: [],
}) as ThreadFacts)

describe('thread binding generations (#2935)', () => {
  it('holds one generation after a full rebind: the second sync adds under 15% to what the first held', async () => {
    const binding = createThreadBinding()
    const before = heapAfterGc()
    binding.sync(threads(), ledger, undefined)
    const one = heapAfterGc() - before
    binding.sync(threads(), ledger, undefined)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const two = heapAfterGc() - before
    expect(binding.boundOf(`pr:acme/${'r'.repeat(100)}#7`)).toHaveLength(1)
    expect(one).toBeGreaterThan(500_000)
    // The second sync's threads replace the first's (each is a new object with its own text), so one generation of the index is the whole difference.
    expect(two).toBeLessThan(one * 1.15)
  })
})
