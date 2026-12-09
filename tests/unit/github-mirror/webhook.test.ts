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
