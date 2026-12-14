// docketship#184: the one TypeSafe call that picks a drafted recommendation also asks for a card's What it changes, Risk and After this.
// TypeSafe answers choices, not prose, so each field is a candidate sentence the code built and the Choice picked. A field whose answer is missing, outside the candidates or below the thresholds stays unset.
import { describe, expect, it } from 'vitest'
import { diffStat, readInsight } from '../../../src/core/card-insight.js'
import { pickRequest, type RecommendationRead } from '../../../src/core/recommendation-pick.js'

const read: RecommendationRead = {
  options: [
    { op: 'merge', label: 'Merge', outcome: 'merge the PR' },
    { op: 'close-pr', label: 'Close PR', outcome: 'close the pull request' },
  ],
  thread: 'The promote job opens the release PR.',
  prBody: 'Opens the release PR with PROMOTE_PR_TOKEN when that secret exists.',
  insight: {
    story: 'The promote job opens the release PR with a token.',
    epic: 'Release automation',
    diff: { files: 3, added: 80, removed: 2 },
    changes: ['The promote job opens the release PR with PROMOTE_PR_TOKEN when that secret exists.', 'Nothing else changes.'],
    after: ['Linked card: story #1924.', 'The PR merges and story #1924 closes.'],
    reason: '3 files, none on a hold path; CI is green.',
  },
}
const answer = (choice: string, p = 0.9, confidence = 0.9) => ({ type: 'choice', choice, confidence, probabilities: { [choice]: p } })
const good = {
  answers: {
    option: answer('merge'),
    risk: answer('low'),
    reversible: answer('reversible'),
    changes: answer('c0'),
    after: answer('a1'),
  },
}

describe('diffStat', () => {
  it('prints files and signed line counts', () => {
    expect(diffStat({ files: 3, added: 80, removed: 2 })).toBe('3 files, +80 −2')
    expect(diffStat({ files: 1, added: 4, removed: 0 })).toBe('1 file, +4 −0')
  })
})

describe('pickRequest with an insight', () => {
  it('asks the option, risk, reversible, changes and after questions in one request, with the story and epic in the state', () => {
    const body = pickRequest(read)
    expect(Object.keys(body.questions)).toEqual(['option', 'risk', 'reversible', 'changes', 'after'])
    expect(Object.keys(body.questions.risk?.criteria ?? {})).toEqual(['low', 'some', 'high'])
    expect(Object.keys(body.questions.reversible?.criteria ?? {})).toEqual(['reversible', 'not-reversible'])
    expect(Object.keys(body.questions.changes?.criteria ?? {})).toEqual(['c0', 'c1'])
    expect(Object.keys(body.questions.after?.criteria ?? {})).toEqual(['a0', 'a1'])
    expect(body.state).toContain('Release automation')
    expect(body.state).toContain('3 files, +80 −2')
  })
  it('asks only the option question when the read carries no insight', () => {
    const { insight: _, ...plain } = read
    expect(Object.keys(pickRequest(plain).questions)).toEqual(['option'])
  })
})

describe('readInsight', () => {
  it('builds each field from the picked candidate, and adds the diff stat to what it changes', () => {
    expect(readInsight(good, read)).toEqual({
      changes: 'The promote job opens the release PR with PROMOTE_PR_TOKEN when that secret exists. 3 files, +80 −2.',
      risk: { level: 'low', reversible: true, reason: '3 files, none on a hold path; CI is green.' },
      after: 'The PR merges and story #1924 closes.',
    })
  })
  it('leaves a field unset when its answer is missing, outside the candidates, or below the thresholds', () => {
    const answers = { ...good.answers, changes: answer('c9'), after: answer('a0', 0.2), risk: answer('low', 0.9, 0.1) }
    expect(readInsight({ answers }, read)).toEqual({})
  })
  it('leaves risk unset when reversible is missing', () => {
    const { reversible: _, ...answers } = good.answers
    expect(readInsight({ answers }, read).risk).toBeUndefined()
  })
  it('returns no fields for a response with no answers', () => {
    expect(readInsight({}, read)).toEqual({})
    expect(readInsight(null, read)).toEqual({})
  })
})
