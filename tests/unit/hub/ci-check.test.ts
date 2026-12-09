// STL-11: a check run names every PR of its commit; the hub counts the stories of each PR once.
import { describe, expect, it } from 'vitest'
import { completedCheckOf, storiesClosedByAny } from '../../../packages/hub/src/ci-check.js'

const run = (pullRequests: Array<{ number: number }>) => ({
  action: 'completed',
  check_run: { name: 'unit', status: 'completed', conclusion: 'success', started_at: '2026-11-01T10:00:00Z', completed_at: '2026-11-01T10:02:00Z', pull_requests: pullRequests },
})

describe('completedCheckOf', () => {
  it('lists every PR the check run names, with the first as the subject', () => {
    const check = completedCheckOf({ id: 'd1', repo: 'o/r', event: 'check_run', state: run([{ number: 5 }, { number: 6 }]) })
    expect(check?.prs).toEqual([5, 6])
    expect(check?.pr).toBe(5)
    expect(check?.durationMs).toBe(120000)
    expect(check?.deliveryId).toBe('d1')
  })

  it('lists a PR once when the delivery names one that the run repeats', () => {
    expect(completedCheckOf({ id: 'd1', repo: 'o/r', pr: 5, state: run([{ number: 5 }]) })?.prs).toEqual([5])
  })

  it('has no PR when the run lists none and the delivery names none', () => {
    const check = completedCheckOf({ id: 'd1', repo: 'o/r', state: run([]) })
    expect(check?.pr).toBeNull()
    expect(check?.prs).toEqual([])
  })

  it('returns null for a run that has not completed', () => {
    expect(completedCheckOf({ id: 'd1', repo: 'o/r', state: { check_run: { name: 'unit', status: 'in_progress', started_at: 'x', completed_at: 'y' } } })).toBeNull()
  })
})

describe('storiesClosedByAny', () => {
  const closes = (_repo: string, pr: number): string[] => ({ 5: ['o/r#1'], 6: ['o/r#1', 'o/r#2'] })[pr] ?? []

  it('counts a story once when several PRs close it', () => {
    expect(storiesClosedByAny(closes, 'o/r', [5, 6])).toEqual(['o/r#1', 'o/r#2'])
  })

  it('reads one PR', () => {
    expect(storiesClosedByAny(closes, 'o/r', [5])).toEqual(['o/r#1'])
  })

  it('returns no stories for no PRs', () => {
    expect(storiesClosedByAny(closes, 'o/r', [])).toEqual([])
  })
})
