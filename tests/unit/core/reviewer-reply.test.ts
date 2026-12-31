// reqts/approvals-reviewer-reply.md: the label plan one reviewer's reply yields on a PR held by an `approvals:` gate.
import { describe, expect, it } from 'vitest'
import type { ApprovalGate } from '../../../src/core/approvals.js'
import { isGateReviewer, reviewerReplyPlan, unreadGateReply } from '../../../src/core/reviewer-reply.js'

const gate = (over: Partial<ApprovalGate> = {}): ApprovalGate => ({
  id: 'domain', stage: 'pr', paths: [], labels: ['needs-a', 'needs-b'], reviewers: ['reviewer-a', 'Reviewer-B'],
  reviewerLabels: [{ login: 'reviewer-a', label: 'needs-a' }, { login: 'Reviewer-B', label: 'needs-b' }],
  clearedBy: 'label:release-ok', nudgeAfterMs: null, blocksStart: false, blocksMerge: true, ...over,
})

describe('reviewerReplyPlan', () => {
  it('adds needs-review and removes the replier\'s label, leaving the other reviewer\'s label', () => {
    expect(reviewerReplyPlan([gate()], 'reviewer-a', ['needs-a', 'needs-b'])).toEqual({ add: ['needs-review'], remove: ['needs-a'] })
  })

  it('matches the login case-insensitively', () => {
    expect(reviewerReplyPlan([gate()], 'reviewer-b', ['needs-a', 'needs-b'])).toEqual({ add: ['needs-review'], remove: ['needs-b'] })
  })

  it('removes the label under the spelling the PR carries', () => {
    expect(reviewerReplyPlan([gate()], 'reviewer-a', ['Needs-A'])).toEqual({ add: ['needs-review'], remove: ['Needs-A'] })
  })

  it.each([
    ['a login in no gate', 'someone-else', ['needs-a', 'needs-b'], [gate()]],
    ['a reviewer whose label the PR no longer carries', 'reviewer-a', ['needs-b'], [gate()]],
    ['a gate with no reviewer_labels', 'reviewer-a', ['needs-a'], [gate({ reviewerLabels: undefined })]],
    ['a story-stage gate', 'reviewer-a', ['needs-a'], [gate({ stage: 'story' })]],
  ])('yields no plan for %s', (_name, login, labels, gates) => {
    expect(reviewerReplyPlan(gates, login, labels)).toBeNull()
  })

  it('merges the labels of every gate that names the login', () => {
    const second = gate({ id: 'second', labels: ['needs-c'], reviewers: ['reviewer-a'], reviewerLabels: [{ login: 'reviewer-a', label: 'needs-c' }] })
    expect(reviewerReplyPlan([gate(), second], 'reviewer-a', ['needs-a', 'needs-c'])).toEqual({ add: ['needs-review'], remove: ['needs-a', 'needs-c'] })
  })
})

// docketship#424: a held story with no PR carries the waiting label itself, so the plan reads a story's labels under the gates whose stage is `story` or `both`.
describe('reviewerReplyPlan for a story', () => {
  it('returns a plan for a stage: both gate whose reviewer_labels maps the login to a label the story carries', () => {
    expect(reviewerReplyPlan([gate({ stage: 'both' })], 'reviewer-a', ['needs-a', 'needs-b'], 'story')).toEqual({ add: ['needs-review'], remove: ['needs-a'] })
  })

  it('returns a plan for a stage: story gate, which a PR plan skips', () => {
    expect(reviewerReplyPlan([gate({ stage: 'story' })], 'reviewer-a', ['needs-a'], 'story')).toEqual({ add: ['needs-review'], remove: ['needs-a'] })
    expect(reviewerReplyPlan([gate({ stage: 'story' })], 'reviewer-a', ['needs-a'], 'pr')).toBeNull()
  })

  it('skips a stage: pr gate for a story', () => {
    expect(reviewerReplyPlan([gate({ stage: 'pr' })], 'reviewer-a', ['needs-a'], 'story')).toBeNull()
  })
})

describe('isGateReviewer', () => {
  it('is true for a login in any gate\'s reviewers, in any case, and false for a login in none', () => {
    expect(isGateReviewer([gate({ stage: 'story', reviewerLabels: undefined })], 'REVIEWER-B')).toBe(true)
    expect(isGateReviewer([gate()], 'someone-else')).toBe(false)
  })
})

describe('unreadGateReply', () => {
  const since = '2026-10-27T10:00:00Z'
  const comment = (login: string | null, createdAt: string, isBot = false) => ({ login, createdAt, isBot })

  it('names the author and time of a gate reviewer\'s comment written after the hold', () => {
    expect(unreadGateReply([gate()], since, [comment('Reviewer-A', '2026-12-01T09:00:00Z')])).toEqual({ by: 'Reviewer-A', at: '2026-12-01T09:00:00Z' })
  })

  it.each([
    ['a comment older than the hold', [comment('reviewer-a', '2026-10-01T09:00:00Z')], since],
    ['a comment from a login in no gate', [comment('someone-else', '2026-12-01T09:00:00Z')], since],
    ['a bot comment', [comment('reviewer-a', '2026-12-01T09:00:00Z', true)], since],
    ['a comment with a deleted author', [comment(null, '2026-12-01T09:00:00Z')], since],
    ['a later comment from another login (the reply was answered)', [comment('reviewer-a', '2026-12-01T09:00:00Z'), comment('docketship[bot]', '2026-12-02T09:00:00Z', true)], since],
    ['a hold with no stamp', [comment('reviewer-a', '2026-12-01T09:00:00Z')], undefined],
  ])('is null for %s', (_name, comments, at) => {
    expect(unreadGateReply([gate()], at, comments)).toBeNull()
  })
})
