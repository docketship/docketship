// docketship#55 / #182: a card whose thread and brief wrote no recommendation carries a model read, never template text. A recommendation the thread wrote keeps its own text and carries no label.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import { cardRecommendation } from '../../../src/core/card-contract.js'
import { OWNER_WAIT, type Presentation, type RowState } from '../../../src/core/model.js'

const pres = (label: string, ops: string[]): Presentation => ({ section: 'needs-you', label, actions: ops.map((op) => ({ op })) } as unknown as Presentation)
const idleOwner = (need: string, detail: string): RowState => ({ kind: 'idle', facts: { kind: 'needs-owner', need, detail } }) as unknown as RowState
const ASK = 'Has a mechanical engineer reviewed the new L2L channel diameters?'
const DRAFT = { storyTitle: 'L2L channels', storyOutcome: 'The channel diameters match the reviewed drawing.', epicTitle: 'Cut the first prototype' }

const waitingOwner = (ending: Record<string, unknown>): RowState =>
  ({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'waiting-on', pr: null, wait: { kind: OWNER_WAIT }, text: ASK, ...ending } }, facts: { kind: 'ready' } }) as unknown as RowState

const TEMPLATE = /The thread's last message says|The PR says|The story is "/

describe('a card whose thread and brief carry no recommendation', () => {
  // docketship#182: the hub writes no recommendation text of its own; only the model read (recommendation-pick.test.ts) fills the line.
  it('carries no recommendation text and no drafted label, so the card shows no recommendation line', () => {
    const d = decisionFor(idleOwner('answer', ASK), pres(ASK, ['answer', 'close']), { title: 'L2L channels', draft: DRAFT })
    expect(d.recommendation).toBeUndefined()
    expect(d.recommendationDrafted).toBeUndefined()
    expect(cardRecommendation(d)).toBeNull()
  })

  it('never writes the template text, with the thread message and the PR body on the card', () => {
    const d = decisionFor(waitingOwner({ context: 'The diameters in the PR changed from 4 mm to 6 mm.' }), pres(ASK, ['reply', 'settle']), { title: 'L2L channels', draft: { ...DRAFT, prBody: 'Widens the L2L channels to 6 mm.' } })
    expect(JSON.stringify(d)).not.toMatch(/The thread's last message says|The story is "/)
    expect(d.recommendation).toBeUndefined()
  })

  // docketship#222: a bare Reply or Answer is the card's blank text box, so these cards use real buttons.
  it('hands the model read the card question, its why, the options, the thread message and the PR body', () => {
    const d = decisionFor(waitingOwner({ context: 'The diameters in the PR changed from 4 mm to 6 mm.' }), pres(ASK, ['settle', 'resume']), { title: 'L2L channels', draft: { ...DRAFT, prBody: 'Widens the L2L channels to 6 mm.' } })
    expect(d.recommendationRead?.question).toBe(d.question)
    expect(d.recommendationRead?.why).toBe(d.why)
    expect(d.recommendationRead?.options.map((o) => o.op)).toEqual(d.options.map((o) => o.op))
    expect(d.recommendationRead?.thread).toContain('from 4 mm to 6 mm')
    expect(d.recommendationRead?.prBody).toContain('Widens the L2L channels')
  })

  it('hands a one-option card to the model read', () => {
    const d = decisionFor(idleOwner('answer', ASK), pres(ASK, ['close']), { title: 'L2L channels' })
    expect(d.options).toHaveLength(1)
    expect(d.recommendationRead?.options).toHaveLength(1)
  })

  it('hands a card with no thread message and no PR text to the model read, on its question and why', () => {
    const d = decisionFor(idleOwner('answer', ASK), pres(ASK, ['answer', 'close']), { title: 'L2L channels' })
    expect(d.recommendationRead).toBeDefined()
    expect(d.recommendationRead?.thread).toBeUndefined()
    expect(d.recommendationRead?.prBody).toBeUndefined()
    expect(d.recommendationRead?.question).toBe(d.question)
  })

  it('presses nothing: the card sets no pick', () => {
    const d = decisionFor(idleOwner('answer', ASK), pres(ASK, ['answer', 'close']), { title: 'L2L channels', draft: DRAFT })
    expect(d.pick).toBeUndefined()
    expect(JSON.stringify(d)).not.toMatch(TEMPLATE)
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
