import { describe, expect, it } from 'vitest'
import { evaluateApprovals, type ApprovalGate, type ApprovalSubject } from '../../../src/core/approvals.js'
import { matchesHoldGlob } from '../../../src/core/facts.js'

const NOW = new Date('2026-12-07T12:00:00Z')

const gate = (over: Partial<ApprovalGate> & Pick<ApprovalGate, 'id'>): ApprovalGate => ({
  stage: 'both',
  paths: [],
  labels: [],
  reviewers: [],
  clearedBy: 'approval',
  nudgeAfterMs: null,
  blocksStart: true,
  blocksMerge: true,
  ...over,
})
const subject = (over: Partial<ApprovalSubject> = {}): ApprovalSubject => ({ stage: 'pr', labels: [], paths: [], approved: false, ...over })
const run = (gates: ApprovalGate[], s: ApprovalSubject) => evaluateApprovals(gates, s, NOW, matchesHoldGlob)

describe('evaluateApprovals matching', () => {
  it('returns an empty verdict when no gate is configured', () => {
    expect(run([], subject({ labels: ['needs-design'] }))).toEqual({ active: [], blocksStart: false, blocksMerge: false, waitingOn: [], reviewersToTag: [] })
  })

  it('matches a gate by path glob at the pr stage', () => {
    const v = run([gate({ id: 'design', paths: ['src/page/**'] })], subject({ paths: ['src/page/v2/row.tsx'] }))
    expect(v.waitingOn).toEqual(['design'])
    expect(v.blocksMerge).toBe(true)
  })

  it('does not match when no changed path fits the glob', () => {
    expect(run([gate({ id: 'design', paths: ['src/page/**'] })], subject({ paths: ['src/core/facts.ts'] })).active).toEqual([])
  })

  it('matches a gate by exact label, in any case', () => {
    expect(run([gate({ id: 'design', labels: ['needs-design'] })], subject({ labels: ['Needs-Design'] })).waitingOn).toEqual(['design'])
  })

  it('matches a gate by label prefix when the entry ends in /*', () => {
    const g = gate({ id: 'security', labels: ['risk/*'] })
    expect(run([g], subject({ labels: ['risk/security'] })).waitingOn).toEqual(['security'])
    expect(run([g], subject({ labels: ['riskless'] })).waitingOn).toEqual([])
  })

  it('matches a gate when either its labels or its paths match', () => {
    const g = gate({ id: 'product', labels: ['needs-product'], paths: ['docs/**'] })
    expect(run([g], subject({ labels: ['needs-product'] })).waitingOn).toEqual(['product'])
    expect(run([g], subject({ paths: ['docs/a.md'] })).waitingOn).toEqual(['product'])
  })

  it('skips a story-only gate at the pr stage and a pr-only gate at the story stage', () => {
    const storyOnly = gate({ id: 's', stage: 'story', labels: ['x'] })
    const prOnly = gate({ id: 'p', stage: 'pr', labels: ['x'] })
    expect(run([storyOnly, prOnly], subject({ stage: 'pr', labels: ['x'] })).waitingOn).toEqual(['p'])
    expect(run([storyOnly, prOnly], subject({ stage: 'story', labels: ['x'] })).waitingOn).toEqual(['s'])
  })

  it('never matches a path-only gate for a story, which carries no changed paths', () => {
    expect(run([gate({ id: 'design', stage: 'both', paths: ['src/page/**'] })], subject({ stage: 'story' })).active).toEqual([])
  })
})

describe('evaluateApprovals clearing', () => {
  it('clears an approval gate once the subject is approved', () => {
    const g = gate({ id: 'design', labels: ['needs-design'] })
    expect(run([g], subject({ labels: ['needs-design'], approved: true })).active).toEqual([])
  })

  it('clears a label:<name> gate when the subject carries that label, in any case', () => {
    const g = gate({ id: 'security', labels: ['risk/security'], clearedBy: 'label:security-ok' })
    expect(run([g], subject({ labels: ['risk/security'], approved: true })).waitingOn).toEqual(['security'])
    expect(run([g], subject({ labels: ['risk/security', 'Security-OK'] })).active).toEqual([])
  })
})

describe('evaluateApprovals verdict', () => {
  it('splits blocksStart and blocksMerge across active gates', () => {
    const v = run(
      [gate({ id: 'a', labels: ['x'], blocksStart: true, blocksMerge: false }), gate({ id: 'b', labels: ['x'], blocksStart: false, blocksMerge: true })],
      subject({ labels: ['x'] }),
    )
    expect(v.blocksStart).toBe(true)
    expect(v.blocksMerge).toBe(true)
    expect(v.active.map((a) => [a.id, a.blocksStart, a.blocksMerge])).toEqual([['a', true, false], ['b', false, true]])
  })

  it('reports no block when every active gate leaves start and merge open', () => {
    const v = run([gate({ id: 'a', labels: ['x'], blocksStart: false, blocksMerge: false })], subject({ labels: ['x'] }))
    expect(v.active).toHaveLength(1)
    expect(v.blocksStart).toBe(false)
    expect(v.blocksMerge).toBe(false)
  })

  it('dedupes waitingOn ids and reviewer handles across gates, keeping config order', () => {
    const v = run(
      [
        gate({ id: 'design', labels: ['x'], reviewers: ['@acme/design', 'ana'] }),
        gate({ id: 'design', paths: ['src/**'], reviewers: ['ana', 'bo'] }),
        gate({ id: 'product', labels: ['x'], reviewers: ['bo'] }),
      ],
      subject({ labels: ['x'], paths: ['src/a.ts'] }),
    )
    expect(v.waitingOn).toEqual(['design', 'product'])
    expect(v.reviewersToTag).toEqual(['@acme/design', 'ana', 'bo'])
  })

  it('names the group on each active entry', () => {
    const [a] = run([gate({ id: 'design', labels: ['x'], reviewers: ['ana'] })], subject({ labels: ['x'] })).active
    expect(a).toMatchObject({ id: 'design', waitingOn: 'design', reviewers: ['ana'] })
  })
})

describe('evaluateApprovals nudge', () => {
  const g = gate({ id: 'design', labels: ['x'], reviewers: ['ana', '@acme/design'], nudgeAfterMs: 72 * 3_600_000 })

  it('is not due before nudge_after has passed since the wait began', () => {
    const [a] = run([g], subject({ labels: ['x'], waitingSince: '2026-12-05T12:00:01Z' })).active
    expect(a!.nudgeDue).toBe(false)
    expect(a!.nudgeText).toBeNull()
  })

  it('is due once nudge_after has passed, with text naming the group, the reviewers and the wait', () => {
    const [a] = run([g], subject({ labels: ['x'], waitingSince: '2026-12-04T12:00:00Z' })).active
    expect(a!.nudgeDue).toBe(true)
    expect(a!.nudgeText).toBe('Waiting 72h on design approval: @ana @acme/design')
  })

  it('is never due without nudge_after or without a wait start', () => {
    expect(run([gate({ id: 'd', labels: ['x'] })], subject({ labels: ['x'], waitingSince: '2020-01-01T00:00:00Z' })).active[0]!.nudgeDue).toBe(false)
    expect(run([g], subject({ labels: ['x'] })).active[0]!.nudgeDue).toBe(false)
  })
})
