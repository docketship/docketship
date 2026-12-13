// docketship#58: a thread that ended on the hub's 403 before the fix deployed (PRs #28 and #49, 0.1.6) reads as stale: the fault is gone, and the owner has nothing to restore.
import { describe, expect, it } from 'vitest'
import { present } from '../../../src/core/present.js'
import { DEFAULT_REPO_POLICY, type PresentAnnotations, type RowState } from '../../../src/core/model.js'
import './../../helpers/test-owner.js'

const none: PresentAnnotations = { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }
const HUB_403 = 'the hub returned {"name":"Forbidden","message":"A api-write credential does not reach repos/:owner/:name:token","code":403}'

const ended = (text: string, endedAt?: string): RowState => ({
  kind: 'busy',
  work: { kind: 'ended', thread: { threadId: 'dk.abc.1' }, draining: false, ...(endedAt === undefined ? {} : { endedAt }), ending: { kind: 'waiting-on', pr: null, text, wait: { kind: 'james' } } },
  facts: { kind: 'ready' },
}) as unknown as RowState

const presented = (text: string, endedAt?: string) => present(ended(text, endedAt), none, DEFAULT_REPO_POLICY, { kind: 'story' })

describe('a card stopped by a since-fixed hub 403 (docketship#58)', () => {
  it('renders as stale when the ending reports the 403 and predates the fix deploy', () => {
    const p = presented(HUB_403, '2026-12-12T20:00:00Z')
    expect(p.staleFault).toMatchObject({ id: 'hub-403' })
    expect(p.label).toMatch(/fixed/i)
    expect(p.primary).toBe('reply')
  })

  it('is not stale when the ending came after the fix deployed', () => {
    expect(presented(HUB_403, '2026-12-13T09:00:00Z').staleFault).toBeUndefined()
  })

  it('is not stale when the ending carries no time', () => {
    expect(presented(HUB_403).staleFault).toBeUndefined()
  })

  it('is not stale when the ending reports another fault', () => {
    expect(presented('create the Slack webhook in the Slack UI', '2026-12-12T20:00:00Z').staleFault).toBeUndefined()
  })
})
