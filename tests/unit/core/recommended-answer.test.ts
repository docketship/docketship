// docketship#3834: the answer a thread's own (Recommended) option gives for a question outside the owner-only list.
import { describe, expect, it } from 'vitest'
import { recommendedAnswer } from '../../../src/core/answer-pass.js'

const q = (question: string, labels: string[]) => ({ question, header: 'Q', multiSelect: false, options: labels.map((label) => ({ label, description: '' })) })

describe('recommendedAnswer', () => {
  it('returns the marked label without its marker', () => {
    expect(recommendedAnswer([q('Post?', ['Yes, post (Recommended)', 'No'])])).toBe('Yes, post')
  })
  it('is null with no questions, no marked option, or a question left unmarked', () => {
    expect(recommendedAnswer(undefined)).toBeNull()
    expect(recommendedAnswer([])).toBeNull()
    expect(recommendedAnswer([q('Post?', ['Yes', 'No'])])).toBeNull()
    expect(recommendedAnswer([q('A?', ['x (Recommended)', 'y']), q('B?', ['p', 'r'])])).toBeNull()
  })
  it('answers each question on its own line when the request holds several', () => {
    expect(recommendedAnswer([q('A?', ['x', 'y (Recommended)']), q('B?', ['p (Recommended)', 'r'])])).toBe('A?: y\nB?: p')
  })
})
