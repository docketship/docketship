import { describe, expect, it } from 'vitest'
import { firstSentence, questionLimitViolation } from '../../../src/core/question-limits.js'

// docketship#3252: the 1b headline limits of a parked question (docketship#3244).

describe('firstSentence', () => {
  it('ends at the first ., ? or ! followed by a space or the end', () => {
    expect(firstSentence('Merge PR 5? It has no hold.')).toBe('Merge PR 5?')
    expect(firstSentence('Ship it now')).toBe('Ship it now')
    expect(firstSentence('v1.2 is out. Then more.')).toBe('v1.2 is out.')
  })
})

describe('questionLimitViolation', () => {
  it('passes a short plain question', () => {
    expect(questionLimitViolation('Should Claude merge the guard PR?')).toBeNull()
  })

  it('names a first sentence over 100 characters with its length', () => {
    const sentence = `Should Claude ${'really '.repeat(20)}merge the guard PR?`
    const violation = questionLimitViolation(`${sentence} Facts follow.`)
    expect(violation).toContain(`${sentence.length} characters`)
    expect(violation).toContain(`over 100`)
    expect(violation).toContain(sentence)
  })

  it('refuses a URL, a SHA, a code span and a check name in the first sentence', () => {
    expect(questionLimitViolation('Merge https://github.com/o/r/pull/5?')).toContain('URL')
    expect(questionLimitViolation('Merge after 3a8b8e8c5 lands?')).toContain('SHA')
    expect(questionLimitViolation('Run `pnpm test` again?')).toContain('code span')
    expect(questionLimitViolation('Is the typecheck failure real?')).toContain('check name')
  })

  it('reads only the first sentence: facts after it may hold a URL', () => {
    expect(questionLimitViolation('Merge the guard PR? See https://github.com/o/r/pull/5 at 3a8b8e8c5.')).toBeNull()
  })
})
