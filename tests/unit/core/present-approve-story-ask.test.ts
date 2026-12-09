// docketship#5481: a thread that ended asking "Approve story 2610 so Claude can add the label?" got a card with Reply and Settle only. the owner-step reader refused every ask with a `?`, so the Approve button never appeared.
import { describe, expect, it } from 'vitest'
import { present } from '../../../src/core/present.js'
import { decisionFor } from '../../../src/core/decision.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import type { PresentAnnotations, RowState } from '../../../src/core/model.js'

const none: PresentAnnotations = { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }
const ASK = 'Approve story 2610 so Claude can add the label?'
const ended = (text: string): RowState => ({
  kind: 'busy',
  work: { kind: 'ended', thread: { threadId: 't' }, draining: false, ending: { kind: 'waiting-on', pr: null, text, wait: { kind: 'james' } } },
  facts: { kind: 'ready' },
}) as unknown as RowState
const show = (text: string, number: number | null = 2610) => {
  const state = ended(text)
  const subject = { kind: 'story' as const, ...(number === null ? {} : { number }) }
  const p = present(state, none, DEFAULT_REPO_POLICY, subject)
  return { p, decision: decisionFor(state, p, { title: 'STORY: a made-up session cookie' }) }
}

describe('a thread asking the owner to approve its own story (docketship#5481)', () => {
  it('offers Approve as the primary action beside Reply and Settle', () => {
    const { p, decision } = show(ASK)
    expect(p.primary).toBe('approve')
    expect(p.actions.map((a) => a.op)).toEqual(expect.arrayContaining(['approve', 'reply', 'settle']))
    expect(decision.options.map((o) => o.op)).toEqual(expect.arrayContaining(['approve', 'reply', 'settle']))
  })

  it('reads the ask without its question mark and with the story number', () => {
    expect(show('Approve story 2610?').p.primary).toBe('approve')
    expect(show('Approve story #2610 so Claude can add the label?').p.primary).toBe('approve')
  })

  it('keeps Reply as primary when the ask names another story', () => {
    const { p } = show('Approve story 2611 so Claude can add the label?')
    expect(p.primary).toBe('reply')
    expect(p.actions.map((a) => a.op)).not.toContain('approve')
  })

  it('keeps Reply as primary when the row number is unknown', () => {
    expect(show(ASK, null).p.actions.map((a) => a.op)).not.toContain('approve')
  })

  it('keeps Reply as primary for an ask that is not an approval of a story', () => {
    for (const text of ['add the domain-reviewed label?', 'Approve story 2610 and merge PR 7?', 'Do not approve story 2610?']) {
      expect(show(text).p.actions.map((a) => a.op)).not.toContain('approve')
    }
  })
})
