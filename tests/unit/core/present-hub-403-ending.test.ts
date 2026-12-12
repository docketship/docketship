// docketship#23: a thread that ended `WAITING ON OWNER` and quotes the hub's own 403 asks the owner for a step the owner cannot take from the card.
// The row belongs to the hub-fix lane (`need: 'fix'`, shown last on /needs, counted under fixes, never under Do now), not to Do now.
import { describe, expect, it } from 'vitest'
import { present } from '../../../src/core/present.js'
import { DEFAULT_REPO_POLICY, type PresentAnnotations, type RowState } from '../../../src/core/model.js'
import type { AttentionRow } from '../../../src/core/attention.js'
import { reviewQueue } from '../../../src/core/needs-matrix.js'
import { needsStatus } from '../../../src/page/v2/needs-v2-model.js'
import './../../helpers/test-owner.js'

const none: PresentAnnotations = { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }
const NOW = Date.parse('2026-12-10T22:00:00.000Z')
const HUB_403 = 'the hub returned {"name":"Forbidden","message":"A api-write credential does not reach repos/:owner/:name:token","code":403}'

const ownerWait = (text: string): RowState => ({
  kind: 'busy',
  work: { kind: 'ended', thread: { threadId: 'dk.abc.1' }, draining: false, ending: { kind: 'waiting-on', pr: null, text, wait: { kind: 'james' } } },
  facts: { kind: 'ready' },
}) as unknown as RowState

const cardFor = (text: string) => {
  const presentation = present(ownerWait(text), none, DEFAULT_REPO_POLICY, { kind: 'story' })
  const row = {
    key: 'story:acme/app#7', kind: 'story', repo: 'acme/app', title: 'Story 7', url: null, updatedAt: '2026-12-10T20:00:00Z', threadUrl: null, presentation,
  } as unknown as AttentionRow
  return { presentation, status: needsStatus(reviewQueue([row], {}), NOW) }
}

describe('a thread ending that reports a docketship 403 (docketship#23)', () => {
  it('lands in the hub-fix lane and not in Do now', () => {
    const { presentation, status } = cardFor(HUB_403)
    expect(presentation).toMatchObject({ section: 'needs-you', need: 'fix' })
    expect(presentation.label).toContain('credential does not reach')
    expect(status).toMatchObject({ doNow: 0, fixes: 1 })
  })

  it('keeps an owner step with no hub failure in its current lane', () => {
    const { presentation, status } = cardFor('create the Slack webhook in the Slack UI')
    expect(presentation).toMatchObject({ section: 'needs-you', need: 'answer', primary: 'reply' })
    expect(status.fixes).toBe(0)
  })
})
