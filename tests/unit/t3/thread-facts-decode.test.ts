// docketship#1408: one decodeThreadFacts replaces the safeParse-and-warn loops in t3-source, synced-t3-source and remote-threads.
import { describe, expect, it } from 'vitest'
import { decodeThreadFacts } from '../../../src/t3/thread-facts-decode.js'

const AT = '2026-11-02T00:00:00.000Z'

const valid = {
  threadId: 't-1',
  createdAt: AT,
  updatedAt: AT,
  settledAt: null,
  archivedAt: null,
  deletedAt: null,
  lastVisitedAt: null,
  branch: null,
  relationshipToParent: null,
  parentThreadId: null,
  pullRequests: [],
  runs: [],
  messages: [],
  openUserInput: null,
  subagents: [],
}

describe('decodeThreadFacts', () => {
  it('returns the parsed facts and never calls the rejection callback for a valid thread', () => {
    const heard: unknown[] = []
    const facts = decodeThreadFacts(valid, (issues) => heard.push(issues))
    expect(facts?.threadId).toBe('t-1')
    expect(heard).toEqual([])
  })

  it('returns null and hands the zod issues to the callback for an invalid thread', () => {
    const heard: Array<readonly { path: PropertyKey[]; message: string }[]> = []
    const facts = decodeThreadFacts({ ...valid, runs: 'none', createdAt: 5 }, (issues) => heard.push(issues))
    expect(facts).toBeNull()
    expect(heard).toHaveLength(1)
    expect(heard[0]!.map((issue) => issue.path.join('.')).sort()).toEqual(['createdAt', 'runs'])
  })

  it('returns null for a value that is not an object', () => {
    expect(decodeThreadFacts('x', () => undefined)).toBeNull()
  })
})

