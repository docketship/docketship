// #1133: the pure `issues` reducer. No store, no clock, no picker imports.
import { describe, expect, it } from 'vitest'
import { applyIssuesEvent } from '../../../src/github-mirror/reduce.js'
import type { MirrorIssue, WebhookEvent } from '../../../src/github-mirror/types.js'

const REPO = 'acme/app'

function payload(number: number, over: Record<string, unknown> = {}) {
  return {
    number,
    title: `Issue ${number}`,
    state: 'open',
    state_reason: null,
    body: 'body',
    html_url: `https://github.com/${REPO}/issues/${number}`,
    updated_at: '2026-10-29T12:00:00Z',
    created_at: '2026-10-01T00:00:00Z',
    closed_at: null,
    labels: [{ name: 'ready', color: '0e8a16' }],
    assignees: [{ login: 'example-owner' }],
    ...over,
  }
}

function held(number: number, over: Partial<MirrorIssue> = {}): MirrorIssue {
  return {
    number,
    title: `Issue ${number}`,
    state: 'open',
    stateReason: null,
    body: 'body',
    url: `https://github.com/${REPO}/issues/${number}`,
    updatedAt: '2026-10-29T11:00:00Z',
    labels: [{ name: 'ready', color: '0e8a16' }],
    comments: [{ id: 1, body: 'a comment' }],
    parent: { number: 9, state: 'open', labels: [] },
    blockedBy: [{ number: 4, state: 'open' }],
    ...over,
  }
}

function event(action: string, issue: Record<string, unknown>): WebhookEvent {
  return { id: 'd-1', repo: REPO, event: 'issues', action, payload: { action, issue } }
}

describe('applyIssuesEvent (#1133)', () => {
  it('keeps the count of unlisted blockers across an edit, which carries no blockers (#4829)', () => {
    const after = applyIssuesEvent([held(1, { unlistedBlockers: 1 })], event('edited', payload(1, { title: 'Renamed' })))
    expect(after?.issues[0]?.unlistedBlockers).toBe(1)
  })

  it('updates an edited issue in place and keeps its comments and edges', () => {
    const before = [held(1), held(2)]
    const after = applyIssuesEvent(before, event('edited', payload(1, { title: 'Renamed', body: 'new body', labels: [{ name: 'blocked', color: 'd73a4a' }] })))

    expect(after?.changed).toEqual([1])
    expect(after?.removed).toEqual([])
    expect(after?.needsBackfill).toBe(false)
    expect(after?.issues.map((issue) => issue.number)).toEqual([1, 2])
    expect(after?.issues[0]).toMatchObject({ title: 'Renamed', body: 'new body', labels: [{ name: 'blocked', color: 'd73a4a' }] })
    expect(after?.issues[0]?.comments).toEqual([{ id: 1, body: 'a comment' }])
    expect(after?.issues[0]?.parent).toEqual({ number: 9, state: 'open', labels: [] })
    expect(after?.issues[0]?.blockedBy).toEqual([{ number: 4, state: 'open' }])
  })

  it('closes an issue and records the state reason', () => {
    const after = applyIssuesEvent([held(1)], event('closed', payload(1, { state: 'closed', state_reason: 'completed', closed_at: '2026-10-29T12:00:00Z' })))

    expect(after?.issues[0]).toMatchObject({ state: 'closed', stateReason: 'completed', closedAt: '2026-10-29T12:00:00Z' })
  })

  it('removes a deleted issue and leaves the rest alone', () => {
    const after = applyIssuesEvent([held(1), held(2)], event('deleted', payload(1)))

    expect(after?.issues.map((issue) => issue.number)).toEqual([2])
    expect(after?.removed).toEqual([1])
  })

  it('adds an opened issue and asks for a backfill, because the payload carries no edges', () => {
    const after = applyIssuesEvent([], event('opened', payload(3)))

    expect(after?.issues.map((issue) => issue.number)).toEqual([3])
    expect(after?.needsBackfill).toBe(true)
  })

  it('returns null for an update to an issue the mirror does not hold', () => {
    expect(applyIssuesEvent([held(1)], event('edited', payload(2)))).toBeNull()
  })

  it('is pure: it leaves its input untouched', () => {
    const before = [held(1)]
    const copy = structuredClone(before)
    applyIssuesEvent(before, event('edited', payload(1, { title: 'Changed' })))
    expect(before).toEqual(copy)
  })
})