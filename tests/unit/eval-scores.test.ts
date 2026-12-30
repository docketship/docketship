// docketship#405: the nightly eval night, as the review report holds it. A night is scored or "no score"; a case with no conclusive trial has no score and is never a zero.
import { describe, expect, it } from 'vitest'
import { compareNights, evalLines, nightOf, readEvalSummary } from '../../src/core/eval-scores.ts'

const summary = (cases: Array<{ id: string; passed: number; conclusive: number; trials?: number }>) => ({
  model: 'sonnet',
  trials: 3,
  passed: cases.reduce((n, c) => n + c.passed, 0),
  conclusive: cases.reduce((n, c) => n + c.conclusive, 0),
  score: 0.5,
  costUsd: 1.88,
  cases: cases.map((c) => ({ id: c.id, theme: 't', passed: c.passed, conclusive: c.conclusive, trials: c.trials ?? 3, failedChecks: {} })),
})

describe('readEvalSummary', () => {
  it('reads the per-case scores and the cost of a summary.json', () => {
    expect(readEvalSummary(summary([{ id: 'a', passed: 3, conclusive: 3 }]))).toEqual({ cases: [{ id: 'a', passed: 3, conclusive: 3 }], costUsd: 1.88 })
  })
  it('returns null for a value that is no summary', () => {
    expect(readEvalSummary({ cases: 'x' })).toBeNull()
    expect(readEvalSummary(null)).toBeNull()
  })
})

describe('nightOf', () => {
  it('scores a clean run', () => {
    expect(nightOf({ exitCode: 0, summary: summary([{ id: 'a', passed: 2, conclusive: 3 }]) })).toEqual({ kind: 'scored', cases: [{ id: 'a', passed: 2, conclusive: 3 }], costUsd: 1.88 })
  })
  it('records no score for a run that exits non-zero, even when it left a summary', () => {
    const night = nightOf({ exitCode: 1, summary: summary([{ id: 'a', passed: 0, conclusive: 3 }]) })
    expect(night.kind).toBe('no-score')
  })
  it('records no score when every trial was inconclusive, never a zero', () => {
    const night = nightOf({ exitCode: 0, summary: summary([{ id: 'a', passed: 0, conclusive: 0 }, { id: 'b', passed: 0, conclusive: 0 }]) })
    expect(night).toEqual({ kind: 'no-score', reason: 'every trial was inconclusive' })
  })
  it('records no score when the run wrote no readable summary', () => {
    expect(nightOf({ exitCode: 0, summary: null }).kind).toBe('no-score')
  })
})

describe('compareNights', () => {
  it('pairs each case with its score on the last scored night', () => {
    const tonight = { kind: 'scored' as const, cases: [{ id: 'a', passed: 1, conclusive: 3 }, { id: 'b', passed: 3, conclusive: 3 }], costUsd: 1 }
    const last = [{ id: 'a', passed: 3, conclusive: 3 }]
    expect(compareNights(tonight, last)).toEqual({
      kind: 'scored',
      costUsd: 1,
      cases: [{ id: 'a', passed: 1, conclusive: 3, previous: { passed: 3, conclusive: 3 } }, { id: 'b', passed: 3, conclusive: 3, previous: null }],
    })
  })
  it('passes a no-score night through', () => {
    expect(compareNights({ kind: 'no-score', reason: 'x' }, [])).toEqual({ kind: 'no-score', reason: 'x' })
  })
})

describe('evalLines', () => {
  const scored = (cases: Array<{ id: string; passed: number; conclusive: number; previous: { passed: number; conclusive: number } | null }>) => ({ kind: 'scored' as const, costUsd: 1, cases })
  it('names a case whose score fell and both scores', () => {
    expect(evalLines(scored([{ id: 'ship-chained-on-check', passed: 1, conclusive: 3, previous: { passed: 3, conclusive: 3 } }]))).toEqual(['ship-chained-on-check fell from 3/3 to 1/3'])
  })
  it('lists a case that held, rose or is new next to its last score', () => {
    expect(evalLines(scored([
      { id: 'held', passed: 3, conclusive: 3, previous: { passed: 3, conclusive: 3 } },
      { id: 'rose', passed: 3, conclusive: 3, previous: { passed: 1, conclusive: 3 } },
      { id: 'new', passed: 2, conclusive: 3, previous: null },
    ]))).toEqual(['held held at 3/3', 'rose rose from 1/3 to 3/3', 'new scored 2/3 (no earlier night to compare)'])
  })
  it('compares by share when the conclusive counts differ', () => {
    expect(evalLines(scored([{ id: 'a', passed: 1, conclusive: 2, previous: { passed: 3, conclusive: 3 } }]))).toEqual(['a fell from 3/3 to 1/2'])
  })
  it('says a case with no conclusive trial has no score, and never writes 0', () => {
    const [line] = evalLines(scored([{ id: 'a', passed: 0, conclusive: 0, previous: { passed: 3, conclusive: 3 } }]))
    expect(line).toBe('a has no score tonight (every trial was inconclusive); last scored 3/3')
  })
  it('reports a night with no score and its reason', () => {
    expect(evalLines({ kind: 'no-score', reason: 'the eval run exited 1' })).toEqual(['No eval score tonight: the eval run exited 1'])
  })
})
