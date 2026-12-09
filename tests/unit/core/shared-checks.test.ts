import { describe, expect, it } from 'vitest'
import { repoWideCheckFailures } from '../../../src/core/facts.js'
import type { RequiredCheckPr } from '../../../src/core/model.js'

const pr = (number: number, checks: RequiredCheckPr['checks']): RequiredCheckPr => ({ number, headSha: `head-${number}`, checks })
const check = (name: string, state: 'failure' | 'success' | 'pending', required = true) => ({ name, state, required })

describe('repo-wide required checks (#981)', () => {
  it('finds the same required failure on every open PR', () => {
    expect(repoWideCheckFailures([pr(1, [check('review', 'failure')]), pr(2, [check('review', 'failure')])])).toEqual(['review'])
  })

  it('never files for one PR, optional checks, missing checks, pending checks, or a passing PR', () => {
    expect(repoWideCheckFailures([pr(1, [check('review', 'failure')])])).toEqual([])
    for (const second of [[], [check('review', 'failure', false)], [check('review', 'success')], [check('review', 'pending')]]) {
      expect(repoWideCheckFailures([pr(1, [check('review', 'failure')]), pr(2, second)])).toEqual([])
    }
  })

  it('does not mistake mixed results for the same check name for a common failure', () => {
    expect(repoWideCheckFailures([pr(1, [check('review', 'failure'), check('review', 'success')]), pr(2, [check('review', 'failure')])])).toEqual([])
  })
})
