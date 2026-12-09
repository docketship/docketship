// Shared builders for the pr-table tests: one facts builder per PR state, so a row's minimal input matches that row and no earlier one.
import type { PrFactsInput, PrStateName } from '../../../packages/core/src/index.ts'
import { DEFAULT_REPO_POLICY, type IssueFacts, type PrSnapshot, type RepoPolicy } from '../../../src/core/model.js'
import { issue as storyIssue } from '../story-table/helpers.ts'

export const now = new Date('2026-11-05T12:00:00.000Z')
const daysAgo = (n: number): string => new Date(now.getTime() - n * 86_400_000).toISOString()

export const pr = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  key: 'pr:o/r#10', repo: 'o/r', number: 10, title: 'feat: x', url: 'https://github.com/o/r/pull/10', isDraft: false, checks: 'success',
  mergeable: 'MERGEABLE', reviewDecision: null, headRef: 'thread/x', baseRef: 'develop', headSha: 'abc123', labels: [], createdAt: daysAgo(1),
  body: '', files: ['src/a.ts'], filesTruncated: false, closes: [], reviewedSha: null, ...over,
})

/** Risk `low` and no auto-merge: no hold applies to a clean PR. */
export const lowRisk = (over: Partial<RepoPolicy> = {}): RepoPolicy => ({ ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: false, ...over })
export const closedIssue = (n: number): IssueFacts => storyIssue({ key: `story:o/r#${n}`, number: n, state: 'closed' })
export const openIssue = (n: number): IssueFacts => storyIssue({ key: `story:o/r#${n}`, number: n, state: 'open' })

export const facts = (over: Partial<PrSnapshot> = {}, policy: RepoPolicy = lowRisk(), closedIssues: IssueFacts[] = [], extra: Partial<PrFactsInput> = {}): PrFactsInput =>
  ({ pr: pr(over), closedIssues, policy, ...extra })

/** Minimal facts that read as `state`. */
function at(state: PrStateName): PrFactsInput {
  switch (state) {
    case 'ClosingClosed': return facts({ closes: ['story:o/r#5'] }, lowRisk(), [closedIssue(5)])
    case 'Draft': return facts({ isDraft: true })
    case 'Red': return facts({ checks: 'failure' })
    case 'Checking': return facts({ checks: 'pending' })
    case 'Mergeable': return facts()
    case 'NeedsReview': return facts({ labels: ['needs-review'] })
    case 'Auto': return facts({}, lowRisk({ autoMerge: true }))
  }
}

/** For each row id, minimal facts that match that row and no earlier row. */
export const ROW_INPUT: Record<string, PrFactsInput> = {
  'closing-closed': at('ClosingClosed'),
  'draft': at('Draft'),
  'red': at('Red'),
  'checking': at('Checking'),
  'reviewed': facts({ reviewedSha: 'abc123', labels: ['needs-review'] }),
  'needs-review': at('NeedsReview'),
  'no-auto-merge': facts(),
  'bad-created-at': facts({ createdAt: 'soon' }, lowRisk({ autoMerge: true })),
  'auto': at('Auto'),
}
