// REGEX-248: the corpus for src/core/legacy-recommendation.ts, which scripts/lint-regex-baseline.json allowlists. Prose that states a recommendation or lists options must give them; a look-alike must give none.
import { describe, expect, it } from 'vitest'
import { claudeRecommendsLine, legacyParkedQuestion, legacyStatedRecommendation, legacyWrittenRecommendation } from '../../../src/core/legacy-recommendation.js'

describe('positive: prose that states a recommendation or lists options', () => {
  it('claudeRecommendsLine: a `Claude recommends:` line, bold, quoted or bulleted', () => {
    for (const line of ['Claude recommends: merge it. CI is green.', '**Claude recommends:** merge it. CI is green.', '> Claude recommends: merge it. CI is green.', '- Claude recommends: merge it. CI is green.']) {
      expect(claudeRecommendsLine(line), line).toBe('merge it. CI is green.')
    }
  })

  it('claudeRecommendsLine: the paragraph under a bare `Claude recommends:` heading', () => {
    expect(claudeRecommendsLine('Claude recommends:\n\nMerge it.\nCI is green.')).toBe('Merge it. CI is green.')
  })

  it('legacyWrittenRecommendation: the Recommendation line, then a Claude recommends sentence', () => {
    expect(legacyWrittenRecommendation('Recommendation: ship it.')).toBe('ship it.')
    expect(legacyWrittenRecommendation('The run failed. Claude recommends a rerun.')).toBe('Claude recommends a rerun.')
  })

  it('legacyStatedRecommendation: the sentence that recommends', () => {
    expect(legacyStatedRecommendation('Keep the key? Claude recommends keeping it, because it is in use.')).toBe('Claude recommends keeping it, because it is in use.')
  })

  it('legacyParkedQuestion: lettered options with a default', () => {
    const parked = legacyParkedQuestion("Keep three? Options: (a) keep three; (b) keep five. Claude's default: (a), because three is enough.")
    expect(parked?.options.map((o) => o.letter)).toEqual(['a', 'b'])
    expect(parked?.recommended).toBe('a')
    expect(parked?.reason).toBe('three is enough')
  })

  it('legacyParkedQuestion: unlettered options', () => {
    expect(legacyParkedQuestion('Which one? Options: red; green; or blue.')?.options.map((o) => o.label)).toEqual(['red', 'green', 'blue'])
  })
})

describe('negative: look-alikes that state no recommendation or options', () => {
  it('a quoted report is no recommendation', () => {
    expect(legacyWrittenRecommendation('The card now reads "Claude recommends A" and nothing else.')).toBeNull()
    expect(legacyStatedRecommendation('The card now reads "Claude recommends A" and nothing else.')).toBeNull()
  })

  it('a bare heading with only a section label under it is none', () => {
    expect(claudeRecommendsLine('Claude recommends:\nDone when:\n- x')).toBeNull()
  })

  it('text with no recommendation says none', () => {
    expect(claudeRecommendsLine('We merged it yesterday.')).toBeNull()
    expect(legacyStatedRecommendation('We merged it yesterday.')).toBeNull()
  })

  it('a single option is no question', () => {
    expect(legacyParkedQuestion('Keep three? Options: (a) keep three.')).toBeNull()
  })

  it('no Options label is no question', () => {
    expect(legacyParkedQuestion('Keep three or five? Claude recommends three.')).toBeNull()
  })
})
