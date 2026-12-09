// reqts/approvals-policy.md: the story table reads `policy.approvals` and equals storyDisposition (tests/helpers/story-oracle.ts) on every approvals input.
import { describe, expect, it } from 'vitest'
import { evaluateStory } from '../../../packages/core/src/index.ts'
import type { ApprovalGate } from '../../../src/core/approvals.js'
import { storyFacts } from '../../helpers/story-oracle.js'
import { facts, issue, now, policy } from './helpers.ts'

const gate = (over: Partial<ApprovalGate> & Pick<ApprovalGate, 'id'>): ApprovalGate => ({
  stage: 'both', paths: [], labels: [], reviewers: [], clearedBy: 'approval', nudgeAfterMs: null, blocksStart: true, blocksMerge: true, ...over,
})
const active = (approvals?: ApprovalGate[]) => policy({ storyDefault: 'active', ...(approvals === undefined ? {} : { approvals }) })
const product = gate({ id: 'product', labels: ['needs-product'], blocksMerge: false })
const design = gate({ id: 'design', stage: 'pr', paths: ['src/page/**'] })

describe('the story table reads policy.approvals', () => {
  it('holds a story matching a blocking gate on held-external, naming the group id', () => {
    const { row, disposition } = evaluateStory(facts({ labels: ['needs-product'] }, active([product])), now)
    expect(row.id).toBe('held-external')
    expect(disposition).toEqual({ kind: 'held', why: { code: 'external', text: 'product' } })
  })

  it('names every group a story waits on, in config order', () => {
    const second = gate({ id: 'legal', labels: ['needs-product'] })
    const { disposition } = evaluateStory(facts({ labels: ['needs-product'] }, active([product, second])), now)
    expect(disposition).toEqual({ kind: 'held', why: { code: 'external', text: 'product, legal' } })
  })

  it('clears when the story carries approved', () => {
    expect(evaluateStory(facts({ labels: ['needs-product', 'approved'] }, active([product])), now).disposition.kind).toBe('ready')
  })

  it('clears when a label:<name> gate sees its clearing label', () => {
    const g = gate({ id: 'product', labels: ['needs-product'], clearedBy: 'label:product-ok' })
    expect(evaluateStory(facts({ labels: ['needs-product'] }, active([g])), now).disposition.kind).toBe('held')
    expect(evaluateStory(facts({ labels: ['needs-product', 'product-ok'] }, active([g])), now).disposition.kind).toBe('ready')
  })

  it('does not hold for a gate with blocksStart false, a pr-stage gate, or a paths-only gate', () => {
    const labels = ['needs-product', 'src/page/x']
    expect(evaluateStory(facts({ labels }, active([gate({ id: 'p', labels: ['needs-product'], blocksStart: false })])), now).disposition.kind).toBe('ready')
    expect(evaluateStory(facts({ labels }, active([gate({ id: 'p', stage: 'pr', labels: ['needs-product'] })])), now).disposition.kind).toBe('ready')
    expect(evaluateStory(facts({ labels }, active([design])), now).disposition.kind).toBe('ready')
  })

  it('keeps a policy hold ahead of an approvals hold', () => {
    const held = active([product])
    held.holds = [{ labels: ['needs-product'], unless: null, waitingOn: 'outside review' }]
    expect(evaluateStory(facts({ labels: ['needs-product'] }, held), now).disposition).toEqual({ kind: 'held', why: { code: 'external', text: 'outside review' } })
  })

  it('carries the closing PRs on the hold, as storyDisposition does', () => {
    const prs = [{ repo: 'o/r', number: 7, url: 'https://github.com/o/r/pull/7' }]
    const input = facts({ labels: ['needs-product'], closingPrs: prs }, active([product]))
    const { disposition } = evaluateStory(input, now)
    expect(disposition).toEqual(storyFacts(input.issue, input.policy, now).disposition)
  })

  it('a repo with no approvals, or an empty list, reads as before', () => {
    const labelled = facts({ labels: ['needs-product'] }, active())
    expect(evaluateStory(labelled, now).disposition.kind).toBe('ready')
    expect(evaluateStory({ ...labelled, policy: active([]) }, now).disposition.kind).toBe('ready')
  })

  it('equals storyDisposition on a sweep of labels and gate sets', () => {
    const gateSets: Array<ApprovalGate[] | undefined> = [undefined, [], [product], [design], [product, design], [gate({ id: 'x', labels: ['risk/*'] })], [gate({ id: 'x', labels: ['risk/*'], clearedBy: 'label:x-ok' })]]
    const labelSets = [[], ['needs-product'], ['needs-product', 'approved'], ['needs-product', 'agent-in-progress'], ['risk/high'], ['risk/high', 'x-ok'], ['NEEDS-PRODUCT'], ['on-hold', 'needs-product']]
    let held = 0
    for (const approvals of gateSets) {
      for (const labels of labelSets) {
        const input = facts({ labels }, active(approvals))
        const code = storyFacts(input.issue, input.policy, now).disposition
        expect(evaluateStory(input, now).disposition, JSON.stringify({ approvals, labels })).toEqual(code)
        if (code.kind === 'held') held++
      }
    }
    expect(held).toBeGreaterThan(5)
    expect(issue().labels).toEqual([])
  })
})
