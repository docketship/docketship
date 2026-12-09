// docketship#4085: a PR a bisect blamed stays out of every batch and the direct path at that head, and a probe's branch sits under the batch's `docketship/batch/` prefix.
import { describe, expect, it } from 'vitest'
import { batchBranch, batchWaitOf, probeBranch, standingOf } from '../../../src/core/batch-lane.ts'
import { batchRecord, foldBatches, type BatchState } from '../../../src/core/batch-state.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord } from '../../../src/core/model.ts'
import { iso, pr, REPO } from '../../helpers/runtime-fixtures.ts'

const record = (id: string, state: BatchState): AutomationRecord => batchRecord(REPO, 'develop', id, state, iso(0))
const POLICY = { ...DEFAULT_REPO_POLICY, checks: { batch: ['integration'] }, mergeBatch: { max: 4, formWindowMs: 600_000, testTimeoutMs: 2_700_000 } }

describe('probeBranch', () => {
  it('names the probe of the first k PRs under the batch branch, so the repo push trigger docketship/batch/** matches it', () => {
    expect(probeBranch('b-1', 2)).toBe('docketship/batch/b-1-p2')
    expect(probeBranch('b-1', 2).startsWith(`${batchBranch('b-1')}`)).toBe(true)
  })
})

describe('standingOf after a bisect', () => {
  const blamed = foldBatches([record('b-1', { kind: 'landed', prs: [{ number: 7, headSha: 's7' }], guilty: { number: 9, headSha: 's9' } })])

  it('reads the blamed PR at its blamed head as failed, and the same PR at a new head, or any other PR, as batchable', () => {
    expect(standingOf(blamed, REPO, { number: 9, headSha: 's9' })).toEqual({ standing: 'failed', batchId: 'b-1', blamed: true })
    expect(standingOf(blamed, REPO, { number: 9, headSha: 'new' })).toEqual({ standing: 'batchable' })
    expect(standingOf(blamed, REPO, { number: 10, headSha: 's10' })).toEqual({ standing: 'batchable' })
  })

  // docketship#5409: batches b-8709038a39 (#5270) and b-6ab7caa06e (#5272) failed their checks and ran out of time bisecting on 2026-12-03, and both PRs sat unmerged a day. A timeout blames no PR, so the PR re-forms once at that head.
  it('reads a PR batchable after one red batch ran out of time bisecting, and failed after a second at the same head', () => {
    const timedOut = (id: string, prs: Array<{ number: number; headSha: string }>): AutomationRecord => record(id, { kind: 'abandoned', reason: 'ci-timeout', red: true, prs })
    const once = foldBatches([timedOut('b-8709038a39', [{ number: 5270, headSha: 's1' }, { number: 5271, headSha: 's2' }])])
    expect(standingOf(once, REPO, { number: 5270, headSha: 's1' })).toEqual({ standing: 'batchable' })
    const twice = foldBatches([timedOut('b-1', [{ number: 5270, headSha: 's1' }]), timedOut('b-2', [{ number: 5270, headSha: 's1' }])])
    expect(standingOf(twice, REPO, { number: 5270, headSha: 's1' })).toEqual({ standing: 'failed', batchId: 'b-2', blamed: false })
    const pushed = foldBatches([timedOut('b-1', [{ number: 5270, headSha: 's0' }]), timedOut('b-2', [{ number: 5270, headSha: 's1' }])])
    expect(standingOf(pushed, REPO, { number: 5270, headSha: 's1' })).toEqual({ standing: 'batchable' })
    expect(batchWaitOf([timedOut('b-1', [{ number: 9, headSha: 's9' }])], POLICY, pr({ number: 9, headSha: 's9', repo: REPO }), new Date(iso(0)))).toBeNull()
  })

  it('words the stalled-merge reason of a blamed PR', () => {
    const snap = pr({ number: 9, headSha: 's9', repo: REPO })
    const reason = batchWaitOf([record('b-1', { kind: 'landed', prs: [], guilty: { number: 9, headSha: 's9' } })], POLICY, snap, new Date(iso(0)))
    expect(reason?.reason).toContain('blamed it for failing the batch checks')
  })
})
