// docketship#2787: `scopedDueInput` keeps its per-thread index with the bound map it read, so runners that scope one world share it, and a world whose threads moved reads its own.
import { describe, expect, it } from 'vitest'
import type { SubjectKey, ThreadFacts } from '../../src/core/model.ts'
import { threadIdFor } from '../../src/core/work.ts'
import { scopedDueInput, type ScopeWorld } from '../../packages/hub/src/automation-scope.ts'
import { REPO, T0, thread } from '../helpers/runtime-fixtures.ts'

const story = (n: number): SubjectKey => `story:${REPO}#${n}`
const worldOf = (threads: ThreadFacts[]): ScopeWorld => ({ at: new Date(T0), threads, github: { issues: [], prs: [], envs: [], problem: null }, ledger: { launches: [], adopted: {}, snoozes: [], automation: [] } })
const sorted = (keys: Iterable<string>): string[] => [...keys].sort()

describe('scopedDueInput', () => {
  it('widens a subject to the subjects its threads are bound to, and reads the same index for the same threads', () => {
    const t1 = thread({ threadId: threadIdFor(story(1), 'u1'), pullRequests: [{ repo: REPO, number: 9, source: 'manual' }] })
    const world = worldOf([t1])
    const first = scopedDueInput(world, new Set([story(1)]), () => undefined)
    expect(sorted(first.subjects)).toEqual(sorted([story(1), `pr:${REPO}#9`]))
    expect(first.input.allThreads.get(t1.threadId)).toBe(t1)
    const again = scopedDueInput({ ...world, threads: [t1] }, new Set([story(1)]), () => undefined)
    expect(again.boundAll).toBe(first.boundAll)
    expect(sorted(again.subjects)).toEqual(sorted(first.subjects))
  })

  it('reads a moved thread from the world it is given', () => {
    const t1 = thread({ threadId: threadIdFor(story(2), 'u2'), pullRequests: [{ repo: REPO, number: 10, source: 'manual' }] })
    const before = scopedDueInput(worldOf([t1]), new Set([story(2)]), () => undefined)
    const moved = { ...t1, pullRequests: [{ repo: REPO, number: 11, source: 'manual' as const }] }
    const after = scopedDueInput(worldOf([moved]), new Set([story(2)]), () => undefined)
    expect(sorted(before.subjects)).toEqual(sorted([story(2), `pr:${REPO}#10`]))
    expect(sorted(after.subjects)).toEqual(sorted([story(2), `pr:${REPO}#11`]))
    expect(after.input.allThreads.get(t1.threadId)).toBe(moved)
  })

  it('names a thread bound to two subjects under both', () => {
    const shared = thread({ threadId: threadIdFor(story(3), 'u3'), pullRequests: [{ repo: REPO, number: 12, source: 'agent' }] })
    const other = thread({ threadId: threadIdFor(`pr:${REPO}#12`, 'u4') })
    const scope = scopedDueInput(worldOf([shared, other]), new Set([`pr:${REPO}#12` as SubjectKey]), () => undefined)
    expect(sorted(scope.subjects)).toEqual(sorted([story(3), `pr:${REPO}#12`]))
    expect(sorted(scope.input.allThreads.keys())).toEqual(sorted([shared.threadId, other.threadId]))
  })
})
