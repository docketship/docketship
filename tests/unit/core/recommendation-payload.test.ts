// REGEX-244 (epic #237): a thread's recommendation and options as a typed `docketship:questions` payload. The option marked `(Recommended)` is the pick and its description the reason;
// a payload that fails its schema is no payload and never falls back to a prose line; a quoted `Claude recommends` sentence is no recommendation.
import { describe, expect, it } from 'vitest'
import { questionsCommentText } from '../../../src/core/brief.js'
import { parseParkedQuestion } from '../../../src/core/parked-options.js'
import { claudeRecommendsLine } from '../../../src/core/recommendation-line.js'
import { legacyStatedRecommendation } from '../../../src/core/legacy-recommendation.js'
import { payloadRecommendationText, questionsIn, recommendationOf } from '../../../src/core/recommendation-payload.js'

const payload = (question = 'Which record type should the owner add?'): string =>
  questionsCommentText([{ question, header: 'Record', multiSelect: false, options: [
    { label: 'An A record (Recommended)', description: 'The host already has an A record.' },
    { label: 'A CNAME', description: 'It needs a second DNS lookup.' },
  ] }])

describe('a Zod-valid payload', () => {
  it('yields the recommended option and its reason', () => {
    const rec = recommendationOf(questionsIn(`Thread text.\n${payload()}`)!)
    expect(rec).toEqual({ question: 'Which record type should the owner add?', option: 'An A record', reason: 'The host already has an A record.' })
    expect(payloadRecommendationText(payload())).toBe('An A record. The host already has an A record.')
  })

  it('yields the options as lettered choices with the pick named', () => {
    const parked = parseParkedQuestion(`Context line. ${payload()}`)
    expect(parked?.options.map((o) => [o.letter, o.label])).toEqual([['a', 'An A record'], ['b', 'A CNAME']])
    expect(parked?.recommended).toBe('a')
    expect(parked?.reason).toBe('The host already has an A record.')
  })

  it('yields no recommendation when no option is marked', () => {
    const plain = questionsCommentText([{ question: 'Pick one?', header: 'Pick', multiSelect: false, options: [{ label: 'x', description: 'one' }, { label: 'y', description: 'two' }] }])
    expect(payloadRecommendationText(plain)).toBeNull()
    expect(parseParkedQuestion(plain)?.recommended).toBeNull()
  })
})

describe('a payload that fails its schema', () => {
  it('is no payload: not JSON, an empty options array and a header over 12 characters', () => {
    for (const text of ['<!-- docketship:questions not json -->', '<!-- docketship:questions [] -->', '<!-- docketship:questions [{"question":"q","header":"a header over twelve","multiSelect":false,"options":[]}] -->']) {
      expect(questionsIn(text), text).toBeNull()
      expect(payloadRecommendationText(text), text).toBeNull()
    }
  })

  it('never falls back to a prose line in the same text', () => {
    const bad = '<!-- docketship:questions {oops} -->'
    expect(payloadRecommendationText(`${bad} Claude recommends: A. It is cheaper.`)).toBeNull()
    expect(parseParkedQuestion(`Keep three? ${bad} Options: (a) keep three; (b) keep five.`)).toBeNull()
  })

  it('leaves the prose form to the legacy reader when the text holds no marker', () => {
    expect(parseParkedQuestion('Keep three? Options: (a) keep three; (b) keep five.')?.options).toHaveLength(2)
  })
})

describe('a quoted sentence', () => {
  it('now reads "Claude recommends ..." yields no recommendation', () => {
    const quoted = 'The card now reads "Claude recommends A. It is cheaper." and shows no pick.'
    expect(legacyStatedRecommendation(quoted)).toBeNull()
    expect(claudeRecommendsLine(quoted)).toBeNull()
    expect(payloadRecommendationText(quoted)).toBeNull()
  })
})

describe('a multi-sentence prompt', () => {
  it('keeps its declarative sentences without an appended ?', () => {
    const prompt = 'The release branch is green. Prod needs a change window. Ship tonight or wait for Monday'
    const parked = parseParkedQuestion(payload(prompt))
    expect(parked?.question).toBe(prompt)
    expect(parked?.question.endsWith('?')).toBe(false)
  })
})
