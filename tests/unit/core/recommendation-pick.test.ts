// docketship#61 / #182: a card whose thread and brief wrote no recommendation shows the option TypeSafe picked and a reason built from that option's outcome. A read that fails, a pick below its thresholds or an answer outside the options leaves the card with no recommendation.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import { pickRequest, readPick, withRecommendationPick } from '../../../src/core/recommendation-pick.js'
import { OWNER_WAIT, type Presentation, type RowState } from '../../../src/core/model.js'

const ASK = 'Has a mechanical engineer reviewed the new L2L channel diameters?'
const DRAFTED = 'drafted from the thread and PR'
const TEMPLATE = /The thread's last message says|The PR says|The story is "/
const pres = (label: string, ops: string[]): Presentation => ({ section: 'needs-you', label, actions: ops.map((op) => ({ op })) } as unknown as Presentation)
const waitingOwner = (ending: Record<string, unknown>): RowState =>
  ({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'waiting-on', pr: null, wait: { kind: OWNER_WAIT }, text: ASK, ...ending } }, facts: { kind: 'ready' } }) as unknown as RowState
const idleOwner = (detail: string): RowState => ({ kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail } }) as unknown as RowState
const draft = { storyTitle: 'L2L channels', prBody: 'Widens the L2L channels to 6 mm.' }
// docketship#222: the model read offers real buttons only; a bare Reply or Answer is the card's blank text box, so these cards use Settle and Resume.
const card = () => decisionFor(waitingOwner({ context: 'The diameters in the PR changed from 4 mm to 6 mm.' }), pres(ASK, ['settle', 'resume']), { title: 'L2L channels', draft })
const oneOption = () => decisionFor(idleOwner(ASK), pres(ASK, ['settle']), { title: 'L2L channels' })
const sentences = (text: string): string[] => text.split(/(?<=[.!?])\s+/).filter((s) => s !== '')

describe('a card with no written recommendation carries what the model reads', () => {
  it('lists its question, why, options, thread message and PR body', () => {
    const d = card()
    expect(d.recommendationRead?.question).toBe(d.question)
    expect(d.recommendationRead?.why).toBe(d.why)
    expect(d.recommendationRead?.options.map((o) => o.op)).toEqual(d.options.map((o) => o.op))
    expect(d.recommendationRead?.thread).toContain('from 4 mm to 6 mm')
    expect(d.recommendationRead?.prBody).toContain('Widens the L2L channels')
  })
  // docketship#184: the read still carries the card's insight (changes, risk, after), so it exists; it lists no option to pick.
  it('lists no option to pick on a card whose thread wrote a recommendation', () => {
    const d = decisionFor(waitingOwner({ recommendation: 'Wait for the review, because the channels are cut on Friday.' }), pres(ASK, ['reply', 'settle']), { title: 'L2L channels', draft })
    expect(d.recommendationRead?.options).toEqual([])
    expect(d.recommendation).toBe('Wait for the review, because the channels are cut on Friday.')
  })
})

describe('pickRequest', () => {
  it('puts the question, why, thread message and PR body in the state, one criterion per option op, and a fit Noul', () => {
    const read = card().recommendationRead!
    const req = pickRequest(read)
    expect(req.state).toContain(read.question)
    expect(req.state).toContain(read.why)
    expect(req.state).toContain('from 4 mm to 6 mm')
    expect(req.state).toContain('Widens the L2L channels')
    expect(req.questions.option?.type).toBe('choice')
    expect(Object.keys(req.questions.option?.criteria ?? {})).toEqual(read.options.map((o) => o.op))
    expect(req.questions.fits?.type).toBe('noul')
  })
  it('builds a request for a card with one option and no thread message or PR text', () => {
    const read = oneOption().recommendationRead!
    const req = pickRequest(read)
    expect(req.state).toContain(read.question)
    expect(req.state).not.toContain('last message')
    expect(Object.keys(req.questions.option?.criteria ?? {})).toEqual([read.options[0]!.op])
  })
})

describe('readPick', () => {
  const read = () => card().recommendationRead!
  const answer = (choice: string, probability: number, confidence: number, fits = 0.9) => ({ answers: { option: { type: 'choice', choice, confidence, probabilities: { [choice]: probability } }, fits: { type: 'noul', noul: fits, confidence: 0.9 } } })
  it('returns the op of a confident pick', () => {
    const r = read()
    const op = r.options[1]!.op
    expect(readPick(answer(op, 0.9, 0.8), r)).toBe(op)
  })
  it('returns null for a pick below the probability or confidence threshold', () => {
    const r = read()
    const op = r.options[0]!.op
    expect(readPick(answer(op, 0.3, 0.8), r)).toBeNull()
    expect(readPick(answer(op, 0.9, 0.2), r)).toBeNull()
  })
  it('returns null when the Noul says no option fits, even for a certain Choice (a one-option card)', () => {
    const r = oneOption().recommendationRead!
    const op = r.options[0]!.op
    expect(readPick(answer(op, 1, 0.9, 0.1), r)).toBeNull()
    expect(readPick(answer(op, 1, 0.9, 0.9), r)).toBe(op)
  })
  it('throws for an answer outside the options, so a bad answer is never taken for a pick', () => {
    expect(() => readPick(answer('merge', 0.9, 0.9), read())).toThrow('TypeSafe answered choice "merge"')
  })
  it('throws when the fit answer is missing', () => {
    const r = read()
    const op = r.options[0]!.op
    expect(() => readPick({ answers: { option: { type: 'choice', choice: op, confidence: 0.9, probabilities: { [op]: 0.9 } } } }, r)).toThrow('TypeSafe answered without')
  })
})

describe('withRecommendationPick', () => {
  it('writes the option TypeSafe picked and a reason of at most two sentences, labels it drafted, and presses nothing', () => {
    const d = card()
    const second = d.options[1]!
    const picked = withRecommendationPick(d, second.op)
    expect(picked.recommendation?.startsWith(`${second.label}. `)).toBe(true)
    expect(sentences(picked.recommendation!.slice(second.label.length + 2)).length).toBeLessThanOrEqual(2)
    expect(picked.recommendation).not.toMatch(TEMPLATE)
    expect(picked.recommendationDrafted).toBe(DRAFTED)
    expect(picked.pick).toBeUndefined()
    expect(picked.recommendationRead).toBeUndefined()
  })
  it('does not quote the thread message or the PR body', () => {
    const picked = withRecommendationPick(card(), card().options[0]!.op)
    expect(picked.recommendation).not.toContain('from 4 mm to 6 mm')
    expect(picked.recommendation).not.toContain('Widens the L2L channels')
  })
  it('names the single option of a one-option card', () => {
    const d = oneOption()
    const picked = withRecommendationPick(d, d.options[0]!.op)
    expect(picked.recommendation?.startsWith(`${d.options[0]!.label}. `)).toBe(true)
    expect(picked.recommendationDrafted).toBe(DRAFTED)
  })
  it('leaves the card with no recommendation and no label when there is no pick, and drops the read', () => {
    const kept = withRecommendationPick(card(), undefined)
    expect(kept.recommendation).toBeUndefined()
    expect(kept.recommendationDrafted).toBeUndefined()
    expect(kept.recommendationRead).toBeUndefined()
  })
  it('leaves the card with no recommendation when the pick names an op the card lacks', () => {
    const kept = withRecommendationPick(card(), 'merge')
    expect(kept.recommendation).toBeUndefined()
    expect(kept.recommendationDrafted).toBeUndefined()
  })
})
