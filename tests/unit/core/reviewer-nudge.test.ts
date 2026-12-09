import { describe, expect, it } from 'vitest'
import { DEFAULT_REPO_POLICY, type PrSnapshot, type RepoPolicy, type Row } from '../../../src/core/model.js'
import { AutomationIndex } from '../../../src/core/source-lookup.js'
import { NUDGE_WAIT_MS, reviewerNudgeOf, reviewerNudgeText } from '../../../src/core/reviewer-nudge.js'

// reqts/reviewer-nudge-72h.md: the pure decision behind the `reviewer-nudge` rule.

const NOW = new Date('2026-11-24T12:00:00.000Z')
const HOUR = 3_600_000
const at = (hoursAgo: number): string => new Date(NOW.getTime() - hoursAgo * HOUR).toISOString()

const pr = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  key: 'pr:example-owner/widgets#9', repo: 'example-owner/widgets', number: 9, title: 't', url: 'u', isDraft: false, checks: 'success', mergeable: 'MERGEABLE', reviewDecision: null, headRef: 'story/9', baseRef: 'develop',
  headSha: 'a'.repeat(40), labels: [], createdAt: at(200), body: '', files: [], filesTruncated: false, closes: [], reviewedSha: null, author: 'carol', requestedReviewers: ['alice'], reviewRequestedAt: at(72), ...over,
})
const policy = (over: Partial<RepoPolicy> = {}): RepoPolicy => ({ ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true, ...over })
const review: Row['state']['facts'] = { kind: 'needs-review', holds: ['needs-review label'] }
const decide = (over: { pr?: Partial<PrSnapshot>; facts?: Row['state']['facts']; policy?: RepoPolicy | undefined; owner?: string; orgs?: readonly string[] } = {}) =>
  reviewerNudgeOf({ pr: pr(over.pr), facts: over.facts ?? review, policy: 'policy' in over ? over.policy : policy(), ownerLogin: over.owner ?? 'example-owner', ...(over.orgs === undefined ? {} : { orgs: over.orgs }), now: NOW })

describe('reviewerNudgeText', () => {
  it('names one reviewer with the whole days waited', () => {
    expect(reviewerNudgeText(['alice'], 4 * 24 * HOUR + 3 * HOUR)).toBe('@alice, this PR has waited 4 days for your review and is ready for it.')
  })
  it('joins two and three reviewers', () => {
    expect(reviewerNudgeText(['alice', 'bob'], 3 * 24 * HOUR)).toBe('@alice and @bob, this PR has waited 3 days for your review and is ready for it.')
    expect(reviewerNudgeText(['a', 'b', 'c'], 3 * 24 * HOUR)).toBe('@a, @b and @c, this PR has waited 3 days for your review and is ready for it.')
  })
  it('has no em-dash', () => {
    expect(reviewerNudgeText(['alice'], 5 * 24 * HOUR)).not.toContain('—')
  })
})

describe('reviewerNudgeOf', () => {
  it('is not due at 71 hours and is due at 72 hours', () => {
    expect(decide({ pr: { reviewRequestedAt: at(71) } })).toMatchObject({ due: false })
    const due = decide({ pr: { reviewRequestedAt: at(72) } })
    expect(due).toMatchObject({ due: true, reviewers: ['alice'], since: at(72), text: '@alice, this PR has waited 3 days for your review and is ready for it.' })
    expect(NUDGE_WAIT_MS).toBe(72 * HOUR)
  })

  it('is not due while a blocker is the only hold, since the PR does not wait on the reviewer (docketship#4773)', () => {
    expect(decide({ facts: { kind: 'needs-review', holds: ['blocked by example-owner/widgets#3'] } })).toMatchObject({ due: false, reason: 'the PR is not waiting on a person' })
  })

  it('never names the owner or the PR author', () => {
    const due = decide({ pr: { requestedReviewers: ['Example-Owner', 'carol', 'alice'] } })
    expect(due).toMatchObject({ due: true, reviewers: ['alice'] })
    expect(decide({ pr: { requestedReviewers: ['example-owner'] } })).toMatchObject({ due: false })
  })

  it('needs a review request time', () => {
    const { reviewRequestedAt: _drop, ...without } = pr()
    expect(reviewerNudgeOf({ pr: without as PrSnapshot, facts: review, policy: policy(), ownerLogin: 'x', now: NOW })).toMatchObject({ due: false })
    expect(decide({ pr: { reviewRequestedAt: 'not a date' } })).toMatchObject({ due: false })
  })

  it('keeps the comment floors: no comment on a PR with no CI or one the repo merge_hold flags', () => {
    expect(decide({ pr: { checks: 'none' } })).toMatchObject({ due: false, reason: 'the PR has no CI' })
    const held = policy({ mergeHold: { hold: ['migration'], holdPaths: ['**/*.sql'], labels: [] } })
    expect(decide({ policy: held, pr: { title: 'add a migration' } })).toMatchObject({ due: false, reason: 'the repo merge_hold flags the PR (hold: migration)' })
    expect(decide({ policy: held, pr: { files: ['db/schema.sql'] } })).toMatchObject({ due: false, reason: 'the repo merge_hold flags the PR (touches **/*.sql)' })
    expect(decide({ policy: held })).toMatchObject({ due: true })
  })

  it('reads the policy gate: risk low, auto_merge true, reviewer_nudge not false, owner or org repo', () => {
    expect(decide({ policy: policy({ risk: 'some' }) })).toMatchObject({ due: false })
    expect(decide({ policy: policy({ autoMerge: false }) })).toMatchObject({ due: false })
    expect(decide({ policy: policy({ reviewerNudge: false }) })).toMatchObject({ due: false })
    expect(decide({ policy: undefined })).toMatchObject({ due: false })
    expect(decide({ pr: { repo: 'somebody/else', key: 'pr:somebody/else#9' } })).toMatchObject({ due: false })
    expect(decide({ pr: { repo: 'example-owner/tool', key: 'pr:example-owner/tool#9' } })).toMatchObject({ due: true })
    expect(decide({ pr: { repo: 'docketship/docketship', key: 'pr:docketship/docketship#9' } })).toMatchObject({ due: true })
  })

  it('names no private org by default: only the owner and the product org get a comment until the caller lists more', () => {
    const other = { repo: 'acme-corp/widgets', key: 'pr:acme-corp/widgets#9' }
    expect(decide({ pr: other })).toMatchObject({ due: false, reason: 'the repo belongs to neither the owner nor a nudge org' })
    expect(decide({ pr: other, orgs: [] })).toMatchObject({ due: false })
    expect(decide({ pr: other, orgs: ['ACME-Corp'] })).toMatchObject({ due: true })
    expect(decide({ pr: { repo: 'private-org/widgets', key: 'pr:private-org/widgets#9' } })).toMatchObject({ due: false })
    expect(decide({ pr: { repo: 'other-org/widgets', key: 'pr:other-org/widgets#9' }, orgs: ['acme-corp'] })).toMatchObject({ due: false })
  })

  it('skips a draft, an auto PR, a checking PR and a promotion PR', () => {
    expect(decide({ pr: { isDraft: true }, facts: { kind: 'draft' } })).toMatchObject({ due: false })
    expect(decide({ facts: { kind: 'auto', mergesAt: at(0) } })).toMatchObject({ due: false })
    expect(decide({ facts: { kind: 'checking' } })).toMatchObject({ due: false })
    expect(decide({ pr: { baseRef: 'main', headRef: 'develop' } })).toMatchObject({ due: false })
  })

  it('counts a mergeable PR, and a red PR whose failing checks all wait on a person', () => {
    expect(decide({ facts: { kind: 'mergeable' } })).toMatchObject({ due: true })
    const process = decide({ facts: { kind: 'red', why: ['checks'] }, pr: { checks: 'failure', failingChecks: [{ name: 'moscow-review', signature: 'FAILURE' }] } })
    expect(process).toMatchObject({ due: true })
    expect(decide({ facts: { kind: 'red', why: ['checks'] }, pr: { checks: 'failure', failingChecks: [{ name: 'build', signature: 'FAILURE' }] } })).toMatchObject({ due: false })
  })
})

describe('AutomationIndex.reviewerNudgeAt', () => {
  const record = (threadId: string, value: string | null) => ({ threadId, rule: 'reviewer-nudge' as const, key: null, value, at: '2026-11-23T12:00:00.000Z' })
  it('reads the time of a PR subject\'s own reminder, and none for a failed post or another subject', () => {
    const index = new AutomationIndex([record('pr:o/r#1', null), record('pr:o/r#2', 'gh: refused')])
    expect(index.reviewerNudgeAt('pr:o/r#1')).toBe('2026-11-23T12:00:00.000Z')
    expect(index.reviewerNudgeAt('pr:o/r#2')).toBeNull()
    expect(index.reviewerNudgeAt('pr:o/r#3')).toBeNull()
    index.admit(record('pr:o/r#3', null))
    expect(index.reviewerNudgeAt('pr:o/r#3')).toBe('2026-11-23T12:00:00.000Z')
  })
})
