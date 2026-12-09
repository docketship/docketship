// reqts/approvals-policy.md: the PR table reads `policy.approvals` and equals prFacts (src/core/facts.ts) on every approvals input.
import { describe, expect, it } from 'vitest'
import { evaluatePr } from '../../../packages/core/src/index.ts'
import type { ApprovalGate } from '../../../src/core/approvals.js'
import { prFacts } from '../../../src/core/facts.js'
import { facts, lowRisk, now } from './helpers.ts'

const gate = (over: Partial<ApprovalGate> & Pick<ApprovalGate, 'id'>): ApprovalGate => ({
  stage: 'both', paths: [], labels: [], reviewers: [], clearedBy: 'approval', nudgeAfterMs: null, blocksStart: true, blocksMerge: true, ...over,
})
const design = gate({ id: 'design', stage: 'pr', paths: ['src/page/**'] })
const product = gate({ id: 'product', labels: ['needs-product'] })
const withGates = (approvals?: ApprovalGate[]) => lowRisk(approvals === undefined ? {} : { approvals })

describe('the PR table reads policy.approvals', () => {
  it('holds a PR touching a gated path as needs-review, naming the group', () => {
    const { row, facts: out } = evaluatePr(facts({ files: ['src/page/foo.tsx'] }, withGates([design])), now)
    expect(row.id).toBe('needs-review')
    expect(out).toEqual({ kind: 'needs-review', holds: ['awaiting design approval'] })
  })

  it('clears when the review decision is APPROVED', () => {
    expect(evaluatePr(facts({ files: ['src/page/foo.tsx'], reviewDecision: 'APPROVED' }, withGates([design])), now).facts.kind).toBe('mergeable')
  })

  it('clears when a label:<name> gate sees its clearing label', () => {
    const g = gate({ id: 'design', stage: 'pr', paths: ['src/page/**'], clearedBy: 'label:design-ok' })
    expect(evaluatePr(facts({ files: ['src/page/foo.tsx'] }, withGates([g])), now).facts.kind).toBe('needs-review')
    expect(evaluatePr(facts({ files: ['src/page/foo.tsx'], labels: ['design-ok'] }, withGates([g])), now).facts.kind).toBe('mergeable')
  })

  it('holds on a label gate too, and lists each group once', () => {
    const { facts: out } = evaluatePr(facts({ files: ['src/page/foo.tsx'], labels: ['needs-product'] }, withGates([design, product])), now)
    expect(out).toEqual({ kind: 'needs-review', holds: ['awaiting design approval', 'awaiting product approval'] })
  })

  it('does not hold for a gate with blocksMerge false or a story-stage gate', () => {
    const files = ['src/page/foo.tsx']
    expect(evaluatePr(facts({ files }, withGates([gate({ id: 'd', stage: 'pr', paths: ['src/page/**'], blocksMerge: false })])), now).facts.kind).toBe('mergeable')
    expect(evaluatePr(facts({ files }, withGates([gate({ id: 'd', stage: 'story', paths: ['src/page/**'] })])), now).facts.kind).toBe('mergeable')
  })

  it('holds a truncated file list while a blocking gate has paths', () => {
    const { facts: out } = evaluatePr(facts({ filesTruncated: true }, withGates([design])), now)
    expect(out).toEqual({ kind: 'needs-review', holds: ['approval gates: file list truncated'] })
    expect(evaluatePr(facts({ filesTruncated: true }, withGates([product])), now).facts.kind).toBe('mergeable')
  })

  it('a repo with no approvals, or an empty list, reads as before', () => {
    const touching = { files: ['src/page/foo.tsx'], labels: ['needs-product'] }
    expect(evaluatePr(facts(touching, withGates()), now).facts.kind).toBe('mergeable')
    expect(evaluatePr(facts(touching, withGates([])), now).facts.kind).toBe('mergeable')
  })

  it('equals prFacts on a sweep of files, labels, review decisions and gate sets', () => {
    const gateSets: Array<ApprovalGate[] | undefined> = [undefined, [], [design], [product], [design, product], [gate({ id: 'x', paths: ['**/*.sql'], clearedBy: 'label:x-ok' })]]
    const fileSets = [['src/a.ts'], ['src/page/foo.tsx'], ['db/a.sql'], ['a.sql', 'src/page/x.tsx']]
    const labelSets = [[], ['needs-product'], ['x-ok'], ['NEEDS-PRODUCT', 'x-ok'], ['needs-review']]
    let held = 0
    for (const approvals of gateSets) {
      for (const files of fileSets) {
        for (const labels of labelSets) {
          for (const reviewDecision of [null, 'APPROVED'] as const) {
            for (const filesTruncated of [false, true]) {
              const input = facts({ files, labels, reviewDecision, filesTruncated }, withGates(approvals))
              const code = prFacts(input.pr, [], input.policy, now)
              expect(evaluatePr(input, now).facts, JSON.stringify({ approvals, files, labels, reviewDecision, filesTruncated })).toEqual(code)
              if (code.kind === 'needs-review') held++
            }
          }
        }
      }
    }
    expect(held).toBeGreaterThan(20)
  })
})
