// docketship#2787: the hub converts a held thread to the facts `deriveRows` reads once per held object, so a store that hands back the same thread hands back the same facts.
import { describe, expect, it } from 'vitest'
import { threadFactsOf } from '../../packages/hub/src/rows-service.ts'
import { linkThread } from '../helpers/link-threads.js'

const held = (index: number, version = 0) => ({ ...linkThread(index, version), machineId: 'm1', stale: false })

describe('threadFactsOf', () => {
  it('returns the same facts object for the same held thread', () => {
    const thread = held(1)
    expect(threadFactsOf(thread)).toBe(threadFactsOf(thread))
  })

  it('converts an equal but separate held thread to equal facts', () => {
    expect(threadFactsOf(held(1))).toEqual(threadFactsOf(held(1)))
    expect(threadFactsOf(held(1))).not.toBe(threadFactsOf(held(1)))
  })

  it('reads the fields `deriveRows` reads, with absent ones defaulted', () => {
    const facts = threadFactsOf({ ...held(2), openUserInput: { text: 'which repo?', askedAt: '2026-10-09T12:00:00.000Z' } })
    expect(facts).toMatchObject({ threadId: 'thr-2', openUserInput: 'which repo?', lastVisitedAt: null, relationshipToParent: null, pullRequests: [] })
    expect(facts.messages).toHaveLength(6)
  })
})
