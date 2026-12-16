import { describe, expect, it } from 'vitest'
import { questionsOf } from '../../../src/core/brief-options.js'
import { afterClaudeRecommends, claudeRecommendsAt, recommendationFromRest, whyFromRest } from '../../../src/core/card-text.js'

// docketship#272: a `Claude recommends:` label inside a question's later paragraphs or a brief's options moves to the recommendation box.
describe('afterClaudeRecommends', () => {
  it.each([
    ['Claude recommends: merge it.', 'merge it.'],
    ['**Claude recommends:** merge it.', 'merge it.'],
    ['_claude RECOMMENDS_ - merge it.', 'merge it.'],
    ['`Claude recommends\\:` merge it.', 'merge it.'],
  ])('reads the text after the label in %s', (text, rest) => expect(afterClaudeRecommends(text)).toBe(rest))
  it('reads null from text that opens with something else', () => expect(afterClaudeRecommends('Why: Claude recommends merging.')).toBeNull())
  it('finds a label after other text, counting the space before it', () => expect(claudeRecommendsAt('Do X. Claude recommends: Y.')).toBe(5))
})

describe('whyFromRest and recommendationFromRest', () => {
  const rest = 'Why: CI is green.\n\nClaude recommends: merge it.\n\nContext: the hold is old.'
  it('keeps the other paragraphs in the why', () => expect(whyFromRest(rest)).toBe('CI is green. Context: the hold is old.'))
  it('hands the recommendation paragraph to the recommendation', () => expect(recommendationFromRest(rest)).toBe('merge it.'))
  it('reads null when no paragraph carries the label', () => expect(recommendationFromRest('Why: CI is green.')).toBeNull())
})

describe('questionsOf', () => {
  it('cuts a trailing Claude recommends clause off the last option', () => {
    const [q] = questionsOf('- Needs a fix: fix M1 then re-review. - Mark reviewed: merge as is. Claude recommends: Mark reviewed.')
    expect(q!.choices.map((c) => c.outcome)).toEqual(['Fix M1 then re-review.', 'Merge as is.'])
  })
})
