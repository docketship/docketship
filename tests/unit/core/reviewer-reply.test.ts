// reqts/approvals-reviewer-reply.md: the label plan one reviewer's reply yields on a PR held by an `approvals:` gate.
import { describe, expect, it } from 'vitest'
import type { ApprovalGate } from '../../../src/core/approvals.js'
import { reviewerReplyPlan } from '../../../src/core/reviewer-reply.js'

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
