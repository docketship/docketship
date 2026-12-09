// reqts/parallel-attempts.md, "The story row shows attempts and a compare view": the compare table's rows come from the story row's attempts.
// A failed attempt sorts last and carries its failure text; no attempt is ranked or recommended.
import { describe, expect, it } from 'vitest'
import { compareEntries } from '../../../src/core/attempt-compare.js'
import type { AttemptRow, Work } from '../../../src/core/model.js'

const ended = (index: number): Work => ({ kind: 'ended', thread: { threadId: `t${index}` }, ending: { kind: 'claims-done' }, draining: false })
const attempt = (index: number, over: Partial<AttemptRow> = {}): AttemptRow => ({
  index, subject: `story:o/r#${index}` as AttemptRow['subject'], threadId: `t${index}`, branch: `story/1-x-a${index}`, model: `model-${index}`, work: ended(index),
  pr: `o/r#${70 + index}`, diff: { additions: 10 * index, deletions: index, files: index + 1 }, checks: 'success', turns: 10 + index, ...over,
})
const launchFailed = (index: number): AttemptRow =>
  attempt(index, { pr: null, diff: null, checks: null, turns: 0, work: { kind: 'failed', launch: { threadId: `t${index}`, kind: 'start' }, why: 'worktree', at: '2026-11-25T00:00:00.000Z' } })

describe('compareEntries', () => {
  it('carries diff size, checks, turns and model for each attempt', () => {
    const [first] = compareEntries([attempt(1), attempt(2)])
    expect(first).toMatchObject({ index: 1, model: 'model-1', pr: 'o/r#71', diff: { additions: 10, deletions: 1, files: 2 }, checks: 'success', turns: 11, failure: null })
  })

  it('sorts a failed attempt last and shows its failure text', () => {
    const entries = compareEntries([launchFailed(1), attempt(2), attempt(3)])
    expect(entries.map((e) => e.index)).toEqual([2, 3, 1])
    expect(entries[2]).toMatchObject({ index: 1, failure: 'Start failed: worktree', pr: null, diff: null })
  })

  it('names an attempt that ended with no PR, and orders several failures by index', () => {
    const noPr = attempt(2, { pr: null, diff: null, checks: null })
    const entries = compareEntries([launchFailed(3), noPr, attempt(1)])
    expect(entries.map((e) => [e.index, e.failure])).toEqual([[1, null], [2, 'No PR opened'], [3, 'Start failed: worktree']])
  })

  it('keeps a red-checks attempt in index order: red checks are a column, not a failure', () => {
    const entries = compareEntries([attempt(1, { checks: 'failure' }), attempt(2)])
    expect(entries.map((e) => [e.index, e.failure])).toEqual([[1, null], [2, null]])
  })
})
