// docketship#61: a drafted recommendation names the option TypeSafe picked from the thread's last message and the PR body. A read that fails, or a pick below its thresholds, leaves #55's deterministic draft.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import { pickRequest, readPick, withRecommendationPick } from '../../../src/core/recommendation-pick.js'
import { OWNER_WAIT, type Presentation, type RowState } from '../../../src/core/model.js'

const ASK = 'Has a mechanical engineer reviewed the new L2L channel diameters?'
const DRAFTED = 'drafted from the thread and PR'
const pres = (label: string, ops: string[]): Presentation => ({ section: 'needs-you', label, actions: ops.map((op) => ({ op })) } as unknown as Presentation)
const waitingOwner = (ending: Record<string, unknown>): RowState =>
  ({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'waiting-on', pr: null, wait: { kind: OWNER_WAIT }, text: ASK, ...ending } }, facts: { kind: 'ready' } }) as unknown as RowState
const draft = { storyTitle: 'L2L channels', prBody: 'Widens the L2L channels to 6 mm.' }
const card = () => decisionFor(waitingOwner({ context: 'The diameters in the PR changed from 4 mm to 6 mm.' }), pres(ASK, ['reply', 'settle']), { title: 'L2L channels', draft })

describe('a drafted card carries what the pick reads', () => {
  it('lists its options with the thread message and the PR body', () => {
    const d = card()
    expect(d.recommendationDrafted).toBe(DRAFTED)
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
  it('puts the thread message and the PR body in the state and one criterion per option op', () => {
    const read = card().recommendationRead!
    const req = pickRequest(read)
    expect(req.state).toContain('from 4 mm to 6 mm')
    expect(req.state).toContain('Widens the L2L channels')
    expect(req.questions.option?.type).toBe('choice')
    expect(Object.keys(req.questions.option?.criteria ?? {})).toEqual(read.options.map((o) => o.op))
  })
})

describe('readPick', () => {
  const read = () => card().recommendationRead!
  const answer = (choice: string, probability: number, confidence: number) => ({ answers: { option: { type: 'choice', choice, confidence, probabilities: { [choice]: probability } } } })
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
  it('throws for an answer outside the options, so a bad answer is never taken for a pick', () => {
    expect(() => readPick(answer('merge', 0.9, 0.9), read())).toThrow('TypeSafe answered choice "merge"')
  })
})

describe('withRecommendationPick', () => {
  it('leads the recommendation with the option TypeSafe picked, keeps the draft label and facts, and presses nothing', () => {
    const d = card()
    const second = d.options[1]!
    const picked = withRecommendationPick(d, second.op)
    expect(picked.recommendation?.startsWith(`${second.label}.`)).toBe(true)
    expect(picked.recommendation).toContain('from 4 mm to 6 mm')
    expect(picked.recommendationDrafted).toBe(DRAFTED)
    expect(picked.pick).toBeUndefined()
    expect(picked.recommendationRead).toBeUndefined()
  })
  it('leaves #55\'s deterministic draft in place when there is no pick, and drops the read', () => {
    const d = card()
    const kept = withRecommendationPick(d, undefined)
    expect(kept.recommendation).toBe(d.recommendation)
    expect(kept.recommendationDrafted).toBe(DRAFTED)
    expect(kept.recommendationRead).toBeUndefined()
  })
})
