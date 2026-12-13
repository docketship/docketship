// docketship#55: the hub drafts a recommendation when the thread wrote none, and labels it. A recommendation the thread wrote keeps its own text and carries no label.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import { cardRecommendation } from '../../../src/core/card-contract.js'
import { OWNER_WAIT, type Presentation, type RowState } from '../../../src/core/model.js'

const pres = (label: string, ops: string[]): Presentation => ({ section: 'needs-you', label, actions: ops.map((op) => ({ op })) } as unknown as Presentation)
const idleOwner = (need: string, detail: string): RowState => ({ kind: 'idle', facts: { kind: 'needs-owner', need, detail } }) as unknown as RowState
const ASK = 'Has a mechanical engineer reviewed the new L2L channel diameters?'
const DRAFTED = 'drafted from the thread and PR'
const DRAFT = { storyTitle: 'L2L channels', storyOutcome: 'The channel diameters match the reviewed drawing.', epicTitle: 'Cut the first prototype' }

const waitingOwner = (ending: Record<string, unknown>): RowState =>
  ({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'waiting-on', pr: null, wait: { kind: OWNER_WAIT }, text: ASK, ...ending } }, facts: { kind: 'ready' } }) as unknown as RowState

describe('a card whose thread and brief carry no recommendation', () => {
  it('shows a hub-drafted recommendation labeled "drafted from the thread and PR", built from the story and the epic', () => {
    const d = decisionFor(idleOwner('answer', ASK), pres(ASK, ['answer', 'close']), { title: 'L2L channels', draft: DRAFT })
    expect(d.recommendationDrafted).toBe(DRAFTED)
    expect(d.recommendation).toContain('L2L channels')
    expect(d.recommendation).toContain('Cut the first prototype')
    expect(cardRecommendation(d)).not.toBeNull()
  })

  it('names the thread message and the PR body when the card has them', () => {
    const d = decisionFor(waitingOwner({ context: 'The diameters in the PR changed from 4 mm to 6 mm.' }), pres(ASK, ['reply', 'settle']), { title: 'L2L channels', draft: { ...DRAFT, prBody: 'Widens the L2L channels to 6 mm.' } })
    expect(d.recommendationDrafted).toBe(DRAFTED)
    expect(d.recommendation).toContain('from 4 mm to 6 mm')
  })

  it('presses nothing: the drafted recommendation sets no pick', () => {
    const d = decisionFor(idleOwner('answer', ASK), pres(ASK, ['answer', 'close']), { title: 'L2L channels', draft: DRAFT })
    expect(d.pick).toBeUndefined()
  })
})

describe('a card whose thread wrote a recommendation', () => {
  it('shows the thread\'s Recommendation line and no drafted label', () => {
    const rec = 'Wait for the review, because the channels are cut on Friday.'
    const d = decisionFor(waitingOwner({ recommendation: rec }), pres(ASK, ['reply', 'settle']), { title: 'L2L channels', draft: DRAFT })
    expect(d.recommendation).toBe(rec)
    expect(d.recommendationDrafted).toBeUndefined()
  })

  it('shows the recommendation a current brief carries and no drafted label', () => {
    const brief = { head: null, parts: { what: 'w', why: 'y', evidence: 'e', recommendation: 'Wait. The review is Friday.', options: 'o' } }
    const d = decisionFor(idleOwner('answer', ASK), pres(ASK, ['answer']), { brief, draft: DRAFT })
    expect(d.brief?.recommendation).toBe('Wait. The review is Friday.')
    expect(d.recommendationDrafted).toBeUndefined()
  })
})
