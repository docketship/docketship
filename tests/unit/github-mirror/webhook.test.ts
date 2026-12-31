// #2200: the state patch each webhook event carries to the bridge. A `status` delivery carries the commit it names, so a
// covered repo can set the held head's checks from it with no `gh` read.
import { describe, expect, it } from 'vitest'
import { webhookState } from '../../../src/github-mirror/webhook.js'

const statusPayload = {
  id: 1,
  sha: 'abc123',
  name: 'acme/app',
  context: 'docketship/done-when',
  state: 'success',
  description: 'every item holds',
  branches: [{ name: 'story/seven', commit: { sha: 'abc123', url: 'https://api.github.com/x' }, protected: false }],
  repository: { full_name: 'acme/app' },
  sender: { login: 'docketship-bot' },
}

describe('webhookState for a status delivery (#2200)', () => {
  it('returns the sha, context, state and branches of the payload', () => {
    expect(webhookState('status', statusPayload)).toEqual({
      sha: 'abc123',
      context: 'docketship/done-when',
      state: 'success',
      branches: statusPayload.branches,
    })
  })

  it('carries an empty branch list when the payload names no branch', () => {
    const { branches: _branches, ...bare } = statusPayload
    expect(webhookState('status', bare)).toEqual({ sha: 'abc123', context: 'docketship/done-when', state: 'success', branches: [] })
  })

  it('returns null for a payload with no sha, no state or no context', () => {
    expect(webhookState('status', { ...statusPayload, sha: undefined })).toBeNull()
    expect(webhookState('status', { ...statusPayload, state: undefined })).toBeNull()
    expect(webhookState('status', { ...statusPayload, context: undefined })).toBeNull()
    expect(webhookState('status', null)).toBeNull()
  })
})

describe('webhookState for an issues delivery (docketship#3344)', () => {
  const payload = { action: 'labeled', issue: { number: 7, title: 't' }, label: { name: 'approved', color: 'fff' }, sender: { login: 'alice', type: 'User', id: 5 }, repository: { full_name: 'acme/app' } }

  it('carries the label name and the sender login and type, and nothing else of either', () => {
    expect(webhookState('issues', payload)).toEqual({ action: 'labeled', issue: payload.issue, label: { name: 'approved' }, sender: { login: 'alice', type: 'User' } })
  })

  it('leaves label and sender out when the payload has none', () => {
    expect(webhookState('issues', { action: 'edited', issue: payload.issue })).toEqual({ action: 'edited', issue: payload.issue })
  })
})

describe('webhookState for a pull_request_review_comment and a pull_request_review delivery (docketship#154)', () => {
  it('carries the comment id and body, and nothing else of the comment', () => {
    expect(webhookState('pull_request_review_comment', { action: 'created', comment: { id: 31, body: 'nit', path: 'a.ts', user: { login: 'x' } } })).toEqual({ action: 'created', comment: { id: 31, body: 'nit' } })
  })

  it('carries the review id and body and the PR number its path names, and nothing else', () => {
    expect(webhookState('pull_request_review', { action: 'submitted', pull_request: { number: 9, title: 'p' }, review: { id: 55, body: 'ok', state: 'approved' } })).toEqual({ action: 'submitted', pull_request: { number: 9 }, review: { id: 55, body: 'ok' } })
  })

  it('leaves the id out when the payload has none, and sends no patch for a payload with no string body', () => {
    expect(webhookState('pull_request_review_comment', { action: 'created', comment: { body: 'nit' } })).toEqual({ action: 'created', comment: { body: 'nit' } })
    expect(webhookState('pull_request_review', { action: 'submitted', review: { id: 55, body: null } })).toBeNull()
  })
})

// docketship#431: a push names the branch it moved, so the hub reads that branch at the push.
describe('webhookState for a push delivery (#431)', () => {
  it('carries the ref and whether the push created or deleted the branch, and nothing else of the commit list', () => {
    expect(webhookState('push', { ref: 'refs/heads/study/six-folders', created: true, deleted: false, commits: [{ id: 'x' }], repository: { full_name: 'acme/app' } })).toEqual({ ref: 'refs/heads/study/six-folders', created: true, deleted: false })
    expect(webhookState('push', { ref: 'refs/heads/gone', deleted: true })).toEqual({ ref: 'refs/heads/gone', created: false, deleted: true })
  })

  it('sends no patch for a tag push, an empty branch name, or a payload with no ref', () => {
    expect(webhookState('push', { ref: 'refs/tags/v1.0.0' })).toBeNull()
    expect(webhookState('push', { ref: 'refs/heads/' })).toBeNull()
    expect(webhookState('push', { created: true })).toBeNull()
  })
})
