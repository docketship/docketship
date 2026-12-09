// docketship#3231: the agent's thread report carries the T3 flags that stop an explicit settle, and leaves them out while null so an unflagged thread keeps its digest.
import { describe, expect, it } from 'vitest'
import { mapThread } from '../../packages/agent/src/thread-map.js'
import type { ThreadFacts } from '../../src/core/model.js'
import { threadFactsOf } from '../../packages/hub/src/rows-service.js'

const T1 = '2026-11-12T11:00:00.000Z'
const facts = (over: Partial<ThreadFacts> = {}): ThreadFacts => ({
  threadId: 'thr', createdAt: T1, updatedAt: T1, settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null, relationshipToParent: null, parentThreadId: null,
  pullRequests: [], runs: [], messages: [], openUserInput: null, subagents: [], ...over,
})

describe('mapThread flags (#3231)', () => {
  it('carries pinnedAt and autoSettleDisabledAt when T3 set them', () => {
    const thread = mapThread(facts({ pinnedAt: '2026-11-12T09:00:00.000Z', autoSettleDisabledAt: '2026-11-12T09:30:00.000Z' }), undefined, undefined)
    expect(thread).toMatchObject({ pinnedAt: '2026-11-12T09:00:00.000Z', autoSettleDisabledAt: '2026-11-12T09:30:00.000Z' })
  })

  it('leaves both keys out while they are null or absent', () => {
    for (const over of [{}, { pinnedAt: null, autoSettleDisabledAt: null }]) {
      const thread = mapThread(facts(over), undefined, undefined)
      expect(thread).not.toBeNull()
      expect(Object.keys(thread ?? {})).not.toContain('pinnedAt')
      expect(Object.keys(thread ?? {})).not.toContain('autoSettleDisabledAt')
    }
  })
})

describe('mapThread sweep facts (docketship#5286)', () => {
  it('carries ownerTyped and snoozedUntil to the hub thread facts, and leaves them out while unknown', () => {
    const carried = mapThread(facts({ ownerTyped: false, serverUserMessages: ['m9'], snoozedUntil: T1 }), undefined, undefined)
    expect(carried === null ? null : threadFactsOf({ ...carried, machineId: 'm' } as never)).toMatchObject({ ownerTyped: false, serverUserMessages: ['m9'], snoozedUntil: T1 })
    const bare = mapThread(facts(), undefined, undefined)
    expect(Object.keys(bare === null ? {} : threadFactsOf({ ...bare, machineId: 'm' } as never))).not.toContain('ownerTyped')
  })

  it('carries openedAt to the hub thread facts, a null one too, and leaves it out while unknown (docketship#5398)', () => {
    const across = (over: Partial<ThreadFacts>) => { const mapped = mapThread(facts(over), undefined, undefined); return threadFactsOf({ ...mapped, machineId: 'm' } as never) }
    expect(across({ openedAt: T1 }).openedAt).toBe(T1)
    expect(across({ openedAt: null }).openedAt).toBeNull()
    expect(Object.keys(across({}))).not.toContain('openedAt')
  })
})
