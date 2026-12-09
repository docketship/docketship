import { describe, expect, it } from 'vitest'
import type { ApprovalGate } from '../../../src/core/approvals.js'
import { mergeVerdictOf } from '../../../src/core/facts.js'
import { storyFacts } from '../../helpers/story-oracle.js'
import { DEFAULT_REPO_POLICY, type IssueFacts, type PrSnapshot, type RepoPolicy } from '../../../src/core/model.js'

const now = new Date('2026-12-07T12:00:00Z')
const issue = (over: Partial<IssueFacts> = {}): IssueFacts => ({
  key: 'story:o/r#1', repo: 'o/r', number: 1, kind: 'story', title: 't', url: 'https://github.com/o/r/issues/1',
  state: 'open', stateReason: null, createdAt: '2026-12-05T12:00:00Z', updatedAt: '2026-12-06T12:00:00Z', closedAt: null, labels: [], marker: null,
  blockedBy: [], markerRefs: [], hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [], children: [],
  epic: null, dataFindings: [], closingPrs: [], ...over,
})
const pr = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  key: 'pr:o/r#10', repo: 'o/r', number: 10, title: 'feat: x', url: 'https://github.com/o/r/pull/10', isDraft: false, checks: 'success',
  mergeable: 'MERGEABLE', reviewDecision: null, headRef: 'thread/x', baseRef: 'develop', headSha: 'abc123', labels: [], createdAt: '2026-12-06T12:00:00Z',
  body: '', files: ['src/a.ts'], filesTruncated: false, closes: [], reviewedSha: null, ...over,
})
const gate = (over: Partial<ApprovalGate> & Pick<ApprovalGate, 'id'>): ApprovalGate => ({
  stage: 'both', paths: [], labels: [], reviewers: [], clearedBy: 'approval', nudgeAfterMs: null, blocksStart: true, blocksMerge: true, ...over,
})
const policy = (approvals?: ApprovalGate[]): RepoPolicy => ({ ...DEFAULT_REPO_POLICY, risk: 'low', storyDefault: 'active', ...(approvals === undefined ? {} : { approvals }) })

describe('approvals gate a story start', () => {
  const design = gate({ id: 'design', labels: ['needs-design'], blocksMerge: false })

  it('holds a story whose label matches a blocking gate, naming the group', () => {
    expect(storyFacts(issue({ labels: ['needs-design'] }), policy([design]), now).disposition).toEqual({ kind: 'held', why: { code: 'external', text: 'design' } })
  })

  it('lists every group a story waits on', () => {
    const product = gate({ id: 'product', labels: ['needs-design'] })
    expect(storyFacts(issue({ labels: ['needs-design'] }), policy([design, product]), now).disposition).toEqual({ kind: 'held', why: { code: 'external', text: 'design, product' } })
  })

  it('releases the story once the approved label is on it', () => {
    expect(storyFacts(issue({ labels: ['needs-design', 'approved'] }), policy([design]), now).disposition.kind).toBe('ready')
  })

  it('releases the story when a label:<name> gate sees its clearing label', () => {
    const g = gate({ id: 'design', labels: ['needs-design'], clearedBy: 'label:design-ok' })
    expect(storyFacts(issue({ labels: ['needs-design'] }), policy([g]), now).disposition.kind).toBe('held')
    expect(storyFacts(issue({ labels: ['needs-design', 'design-ok'] }), policy([g]), now).disposition.kind).toBe('ready')
  })

  it('does not hold a story for a gate that blocks only the merge', () => {
    expect(storyFacts(issue({ labels: ['needs-design'] }), policy([gate({ id: 'design', labels: ['needs-design'], blocksStart: false })]), now).disposition.kind).toBe('ready')
  })

  it('does not hold a story for a pr-stage gate', () => {
    expect(storyFacts(issue({ labels: ['needs-design'] }), policy([gate({ id: 'design', stage: 'pr', labels: ['needs-design'], blocksStart: true })]), now).disposition.kind).toBe('ready')
  })

  it('changes nothing for a repo with no approvals', () => {
    const labelled = issue({ labels: ['needs-design'] })
    expect(storyFacts(labelled, policy(), now)).toEqual(storyFacts(labelled, policy([]), now))
    expect(storyFacts(labelled, policy(), now).disposition.kind).toBe('ready')
  })
})

describe('approvals gate a PR merge', () => {
  const ui = gate({ id: 'design', stage: 'pr', paths: ['src/page/**'] })

  it('holds a PR whose changed files match a blocking gate', () => {
    expect(mergeVerdictOf(pr({ files: ['src/page/v2/row.tsx'] }), [], policy([ui]))).toEqual({ allowed: false, holds: ['awaiting design approval'] })
  })

  it('lets the PR merge once the review decision is APPROVED', () => {
    expect(mergeVerdictOf(pr({ files: ['src/page/v2/row.tsx'], reviewDecision: 'APPROVED' }), [], policy([ui]))).toEqual({ allowed: true })
  })

  it('lets a PR through when no changed file matches', () => {
    expect(mergeVerdictOf(pr({ files: ['src/core/a.ts'] }), [], policy([ui]))).toEqual({ allowed: true })
  })

  it('holds a PR by its label too', () => {
    expect(mergeVerdictOf(pr({ labels: ['needs-design'] }), [], policy([gate({ id: 'design', labels: ['needs-design'] })])).allowed).toBe(false)
  })

  it('ignores a gate that blocks only the start', () => {
    expect(mergeVerdictOf(pr({ files: ['src/page/a.tsx'] }), [], policy([{ ...ui, blocksMerge: false }]))).toEqual({ allowed: true })
  })

  it('cannot clear a path gate from a truncated file list', () => {
    const verdict = mergeVerdictOf(pr({ files: ['src/a.ts'], filesTruncated: true }), [], policy([ui]))
    expect(verdict).toEqual({ allowed: false, holds: ['approval gates: file list truncated'] })
  })

  it('changes nothing for a repo with no approvals', () => {
    expect(mergeVerdictOf(pr({ files: ['src/page/a.tsx'] }), [], policy())).toEqual({ allowed: true })
  })
})
