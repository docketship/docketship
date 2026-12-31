// docketship#424: a story held by a status marker whose gate reviewer has commented since the hold reads as a row for the owner, with the reply's author and date in its label.
import { describe, expect, it } from 'vitest'
import { storyState, storyStateName } from '../../../packages/core/src/index.ts'
import { present } from '../../../src/core/present.js'
import type { ApprovalGate } from '../../../src/core/approvals.js'
import type { PresentAnnotations, RowState } from '../../../src/core/model.js'
import { facts, marker, now, policy } from './helpers.ts'

const none: PresentAnnotations = { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }
const gate: ApprovalGate = {
  id: 'me-team', stage: 'story', paths: [], labels: [], reviewers: ['reviewer-a', 'reviewer-b'],
  clearedBy: 'label:release-ok', nudgeAfterMs: null, blocksStart: false, blocksMerge: false,
}
const held = marker({ status: 'blocked', rawStatus: 'blocked', reason: 'Waiting on the ME team (reviewer-a, reviewer-b) to reply to questions A to F' })
const heldSince = { login: 'repo-owner', at: '2026-10-27T10:00:00Z' }
const comment = (login: string, createdAt: string, isBot = false) => ({ login, createdAt, isBot })

const rowOf = (over: Parameters<typeof facts>[0]) => {
  const input = facts({ marker: held, markerBy: heldSince, ...over }, policy({ approvals: [gate] }))
  const disposition = storyState(input, now)
  const state: RowState = { kind: 'idle', facts: disposition, t3: 'ok' }
  return { disposition, row: present(state, none, input.policy, { kind: 'story' }) }
}

describe('a held story with an unread gate reviewer reply', () => {
  it('stays in the HeldMarker state, shows the reply author and date in its label, and sits in Needs You', () => {
    const { disposition, row } = rowOf({ recentComments: [comment('reviewer-a', '2026-12-01T09:00:00Z')] })
    expect(storyStateName(disposition)).toBe('HeldMarker')
    expect(row.label).toBe('Reply from @reviewer-a on 1 Dec')
    expect(row.section).toBe('needs-you')
    expect(row.decision?.question).toContain('@reviewer-a replied on this held story')
  })

  it.each([
    ['a comment from a login in no gate', [comment('someone-else', '2026-12-01T09:00:00Z')]],
    ['a gate reviewer comment older than the hold', [comment('reviewer-a', '2026-10-01T09:00:00Z')]],
    ['a gate reviewer comment the thread answered afterward', [comment('reviewer-a', '2026-12-01T09:00:00Z'), comment('docketship[bot]', '2026-12-02T09:00:00Z', true)]],
    ['no comments read', undefined],
  ])('keeps the Held label and section for %s', (_name, recentComments) => {
    const { row } = rowOf(recentComments === undefined ? {} : { recentComments })
    expect(row.label).toBe('Held by repo-owner since 27 Oct')
    expect(row.section).toBe('held')
  })
})
