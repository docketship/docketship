// docketship#2035: row order is pinned. For each pair of base rows, the two rows' minimal inputs are merged into one input; where both predicates match it,
// the earlier row (or one earlier still) must win.
import { describe, expect, it } from 'vitest'
import { STORY_ROWS, evaluateStory, type StoryFactsInput } from '../../../packages/core/src/index.ts'
import type { IssueFacts, RepoPolicy } from '../../../src/core/model.js'
import { issue, now, policy, ROW_INPUT } from './helpers.ts'

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** Field by field: a field one side leaves at its default takes the other side's value; two arrays union; two different scalars conflict. */
function mergeObjects<T extends object>(base: T, a: T, b: T): T | null {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys({ ...base, ...a, ...b })) {
    const dflt = (base as Record<string, unknown>)[key]
    const va = (a as Record<string, unknown>)[key]
    const vb = (b as Record<string, unknown>)[key]
    if (same(va, dflt)) out[key] = vb
    else if (same(vb, dflt) || same(va, vb)) out[key] = va
    else if (Array.isArray(va) && Array.isArray(vb)) out[key] = [...va, ...vb]
    else if (key === 'storyDefault') out[key] = 'proposed'
    else return null
  }
  return out as T
}

function merge(a: StoryFactsInput, b: StoryFactsInput): StoryFactsInput | null {
  const mergedIssue = mergeObjects<IssueFacts>(issue(), a.issue, b.issue)
  const mergedPolicy = mergeObjects<RepoPolicy>(policy(), a.policy, b.policy)
  if (mergedIssue === null || mergedPolicy === null) return null
  const doneClaim = a.doneClaim ?? b.doneClaim
  return doneClaim === undefined ? { issue: mergedIssue, policy: mergedPolicy } : { issue: mergedIssue, policy: mergedPolicy, doneClaim }
}

const base = STORY_ROWS.filter((r) => r.phase === 'base')

describe('row precedence', () => {
  const pairs = base.flatMap((early, i) => base.slice(i + 1).map((late) => ({ early, late, i })))
  const built: string[] = []
  const unbuildable: string[] = []

  for (const { early, late, i } of pairs) {
    it(`${early.id} before ${late.id}`, () => {
      const a = ROW_INPUT[early.id]
      const b = ROW_INPUT[late.id]
      if (a === undefined || b === undefined) throw new Error('missing row input')
      const merged = merge(a, b)
      const bothMatch = merged !== null && early.when(merged, now) !== null && late.when(merged, now) !== null
      if (!bothMatch) {
        unbuildable.push(`${early.id}/${late.id}`)
        return
      }
      built.push(`${early.id}/${late.id}`)
      const winner = evaluateStory(merged, now).row
      expect(base.findIndex((r) => r.id === winner.id), `${winner.id} won over ${early.id} and ${late.id}`).toBeLessThanOrEqual(i)
    })
  }

  it('builds an input matching both rows for most pairs; the eight that cannot be built each need two different markers or a closing PR and none', () => {
    expect(built.length + unbuildable.length).toBe(pairs.length)
    expect(built.length).toBeGreaterThan(pairs.length / 2)
    expect(unbuildable.sort()).toEqual(EXPECTED_UNBUILDABLE)
  })
})

/** An issue has one marker, so rows that each need a different marker status (deferred, blocked with and without refs, active) cannot both match, and owner-inputs needs no closing PR where decision-over-review and in-review need one. */
const EXPECTED_UNBUILDABLE: string[] = [
  'blocked-marker-blocked/stopped', 'blocked-marker-held/blocked-marker-blocked', 'blocked-marker-held/stopped', 'deferred/blocked-marker-blocked', 'deferred/blocked-marker-held', 'deferred/stopped', 'owner-inputs/decision-over-review', 'owner-inputs/in-review',
]
