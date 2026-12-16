import { describe, expect, it } from 'vitest'
import { cardContractProblems, cardRecommendation, choicesPicked } from '../../../src/core/card-contract.js'
import type { Decision } from '../../../src/core/model.js'

const base: Decision = {
  question: 'Merge the PR now?',
  why: 'The PR touches a held path.',
  options: [{ op: 'merge', label: 'Merge', outcome: 'merge the PR now' }],
  pick: 'merge',
  questions: [{ question: 'Merge?', header: 'Decision', multiSelect: false, options: [{ label: 'Merge (Recommended)', description: 'CI is green.' }, { label: 'Hold', description: 'Wait.' }] }],
}
const with_ = (over: Partial<Decision>): Decision => ({ ...base, ...over })

describe('cardRecommendation: a written (Recommended) mark (docketship#235)', () => {
  it.each([
    ['Keep the current pairing (Recommended) until the audit ends. The pairing passes.', 'Keep the current pairing until the audit ends', 'The pairing passes.'],
    ['Yes, run the dev infra apply (Recommended). The pipeline is green.', 'Yes, run the dev infra apply', 'The pipeline is green.'],
    ['Merge the PR (RECOMMENDED). CI is green.', 'Merge the PR', 'CI is green.'],
    ['Merge   (recommended)  now. CI is green.', 'Merge now', 'CI is green.'],
  ])('drops the mark from %s', (recommendation, lead, rest) => {
    expect(cardRecommendation({ ...base, recommendation })).toEqual({ lead, rest })
  })
})

describe('cardContractProblems', () => {
  it('passes a clean card', () => expect(cardContractProblems(base)).toEqual([]))
  it('flags two (Recommended) options in one question', () => {
    const d = with_({ questions: [{ question: 'Q', header: 'D', multiSelect: false, options: [{ label: 'A (Recommended)', description: '' }, { label: 'B (Recommended)', description: '' }] }] })
    expect(cardContractProblems(d).join()).toMatch(/more than one/)
  })
  it('flags a recommendation that leads with another option than the marked one', () => {
    expect(cardContractProblems(with_({ recommendation: 'Hold. Wait for the owner.' })).join()).toMatch(/different option/)
  })
  it('flags a marked option whose op differs from the card pick', () => {
    const d = with_({ pick: 'review', questions: [{ question: 'Q', header: 'D', multiSelect: false, options: [{ label: 'Merge (Recommended)', description: '', op: 'merge' }, { label: 'Hold', description: '' }] }] })
    expect(cardContractProblems(d).join()).toMatch(/different actions/)
  })
  it.each(['The thread gave no recommendation; this card\'s default is to merge.', 'The facts settle no pick.'])('flags the stand-in %s', (recommendation) => {
    expect(cardContractProblems(with_({ recommendation })).join()).toMatch(/stand-in/)
  })
  it.each(['mech-eng. Check the unit', 'HIGH: Check the unit', 'spend. Approve the budget'])('flags the class tag in %s', (question) => {
    expect(cardContractProblems(with_({ question })).join()).toMatch(/class tag/)
  })
  it('does not flag a sentence that merely starts with a word of a class tag', () => {
    expect(cardContractProblems(with_({ question: 'Spend the budget on the build?' }))).toEqual([])
  })
  it('flags the Answer boilerplate', () => {
    expect(cardContractProblems(with_({ why: 'It needs input. Answer: a thread takes your answer and carries on; Close: close the issue.' })).join()).toMatch(/boilerplate/)
  })
  // docketship#233: one single-select question whose recommendation names none of its choices leaves no choice highlighted as Claude's pick.
  it('flags a one-question card whose recommendation names none of the choices', () => {
    const d: Decision = { question: 'Does the tutorial work?', why: 'Only you can walk it.', options: [], recommendation: 'Confirm item 6 by walking the tutorial once, because no test can settle it.', questions: [{ question: 'Does the tutorial work?', header: 'Decision', multiSelect: false, options: [{ label: 'Yes, the tutorial works', description: 'the epic closes' }, { label: 'No, the tutorial falls short', description: 'the thread fixes it' }] }] }
    expect(cardContractProblems(d).join()).toMatch(/recommendation names none of the choices/)
    expect(cardContractProblems({ ...d, recommendation: 'Yes, the tutorial works. The walk found nothing wrong.' })).toEqual([])
    expect(cardContractProblems({ ...d, recommendation: undefined })).toEqual([])
    expect(cardContractProblems({ ...d, questions: [{ ...d.questions![0]!, multiSelect: true }] })).toEqual([])
  })
  it('flags an empty question', () => expect(cardContractProblems(with_({ question: '  ' })).join()).toMatch(/empty question/))
  it('skips the pick rules for a task card', () => {
    expect(cardContractProblems({ question: 'Run the script', why: 'Only you can.', options: [], task: { step: 'Run the script' } })).toEqual([])
  })

  // docketship#3791: an option that names an op the row does not offer starts a thread instead of the action.
  it('flags a decision option whose op the row does not offer', () => {
    const d = with_({ options: [{ op: 'merge', label: 'Merge', outcome: 'merge the PR now' }, { op: 'close-pr', label: 'Close PR', outcome: 'the PR closes' }] })
    expect(cardContractProblems(d, [{ op: 'merge' }]).join()).toMatch(/close-pr.*not offered/)
    expect(cardContractProblems(d, [{ op: 'merge' }, { op: 'close-pr' }])).toEqual([])
  })
  it('flags a question option whose op the row does not offer', () => {
    const d = with_({ questions: [{ question: 'Merge?', header: 'Decision', multiSelect: false, options: [{ label: 'Merge PR 1156 (Recommended)', description: 'CI is green.', op: 'merge' }, { label: 'Hold', description: 'Wait.' }] }] })
    expect(cardContractProblems(d, [{ op: 'fix' }]).join()).toMatch(/merge.*not offered/)
    expect(cardContractProblems(d, [{ op: 'merge' }])).toEqual([])
  })
})

// docketship#207: a model-drafted recommendation whose lead names the one question's option marks that option as Claude's pick.
describe('choicesPicked', () => {
  const one = [{ header: null, choices: [{ label: 'Merge', outcome: 'the PR merges' }, { label: 'Hold', outcome: 'wait' }] }]
  it('marks the option a drafted recommendation names', () => expect(choicesPicked(one, { lead: 'Merge', rest: 'CI is green.', drafted: 'drafted from the thread and PR' })).toBe(true))
  it('marks the option the thread\'s own recommendation names', () => expect(choicesPicked(one, { lead: 'Merge', rest: 'CI is green.' })).toBe(true))
  it('marks nothing when the lead names no option', () => expect(choicesPicked(one, { lead: 'Wait a day', rest: '', drafted: 'drafted from the thread and PR' })).toBe(false))
})

// docketship#272: a recommendation marked only on an option, on an approved card or in a paragraph after the question is the card's recommendation, with no repeated label.
describe('cardRecommendation: the other places a thread writes it (docketship#272)', () => {
  const noRec = (over: Partial<Decision>): Decision => ({ question: 'Which fix?', why: 'w', options: [], ...over })
  it('reads the one (Recommended) option and its description when nothing else is written', () => {
    const d = noRec({ questions: [{ question: 'Which fix?', header: 'Fix', multiSelect: false, options: [{ label: 'Patch the parser (Recommended)', description: 'The test passes.' }, { label: 'Rewrite it', description: 'A week.' }] }] })
    expect(cardRecommendation(d)).toEqual({ lead: 'Patch the parser', rest: 'The test passes.', fromChoice: true })
  })
  // docketship#274: two questions that each mark an option give one recommendation line that names every pick.
  it('joins the picks of two questions that each mark an option', () => {
    const q = (header: string) => ({ question: 'Q', header, multiSelect: false, options: [{ label: 'A (Recommended)', description: 'a' }, { label: 'B', description: 'b' }] })
    expect(cardRecommendation(noRec({ questions: [q('H1'), q('H2')] }))).toEqual({ lead: 'H1: A; H2: A', rest: '', fromChoice: true })
  })
  it('reads an approved card’s recommendation and turns its code tags into backticks', () => {
    const approved = { head: 'MERGE', meta: 'm', tone: 'ask', chips: [], steps: [], options: [], recommendation: 'Merge it. <code>CI</code> is green.' }
    expect(cardRecommendation(noRec({ approved, recommendation: 'Merge. Other words.' }))).toEqual({ lead: 'Merge it', rest: '`CI` is green.' })
  })
  it.each([
    ['Claude recommends: merge it. CI is green.'],
    ['**Claude recommends:** merge it. CI is green.'],
    ['`Claude recommends` merge it. CI is green.'],
    ['claude recommends - merge it. CI is green.'],
  ])('drops the leading label from %s', (recommendation) => {
    expect(cardRecommendation(noRec({ recommendation }))).toEqual({ lead: 'Merge it', rest: 'CI is green.' })
  })
  it('reads a stand-in as no recommendation', () => {
    expect(cardRecommendation(noRec({ recommendation: 'The thread gave no recommendation.' }))).toBeNull()
  })
})
