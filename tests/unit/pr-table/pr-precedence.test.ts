// docketship#2045: row order is pinned. For each pair of rows, the two rows' minimal inputs are merged into one input; where both predicates match it,
// the earlier row (or one earlier still) must win.
import { describe, expect, it } from 'vitest'
import { PR_ROWS, evaluatePr, type PrFactsInput } from '../../../packages/core/src/index.ts'
import type { PrSnapshot, RepoPolicy } from '../../../src/core/model.js'
import { lowRisk, now, pr, ROW_INPUT } from './helpers.ts'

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
    else return null
  }
  return out as T
}

function merge(a: PrFactsInput, b: PrFactsInput): PrFactsInput | null {
  const mergedPr = mergeObjects<PrSnapshot>(pr(), a.pr, b.pr)
  const mergedPolicy = mergeObjects<RepoPolicy>(lowRisk(), a.policy, b.policy)
  if (mergedPr === null || mergedPolicy === null) return null
  return { pr: mergedPr, policy: mergedPolicy, closedIssues: [...a.closedIssues, ...b.closedIssues] }
}

describe('row precedence', () => {
  const pairs = PR_ROWS.flatMap((early, i) => PR_ROWS.slice(i + 1).map((late) => ({ early, late, i })))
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
      const winner = evaluatePr(merged, now).row
      expect(PR_ROWS.findIndex((r) => r.id === winner.id), `${winner.id} won over ${early.id} and ${late.id}`).toBeLessThanOrEqual(i)
    })
  }

  it('builds an input matching both rows for most pairs; the four that cannot be built are the explicit list below', () => {
    expect(built.length + unbuildable.length).toBe(pairs.length)
    expect(built.length).toBeGreaterThan(pairs.length / 2)
    expect(unbuildable.sort()).toEqual(EXPECTED_UNBUILDABLE)
  })
})

/**
 * red/checking: the minimal inputs set `checks` to failure and pending, and one PR has one value.
 * no-auto-merge/auto and no-auto-merge/bad-created-at: the first needs autoMerge false, the others need it true or a parseable date that excludes the first.
 * bad-created-at/auto: auto needs a createdAt that parses, bad-created-at needs one that does not.
 */
const EXPECTED_UNBUILDABLE: string[] = ['bad-created-at/auto', 'no-auto-merge/auto', 'no-auto-merge/bad-created-at', 'red/checking']
