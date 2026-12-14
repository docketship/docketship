// docketship#184: the hub's recommendation read also keeps a card's insight (changes, risk, after) from the same TypeSafe call. A failed read leaves each field unset.
import { describe, expect, it } from 'vitest'
import { createRecommendationPick } from '../../../packages/hub/src/recommendation-pick.ts'
import type { RecommendationRead } from '../../../src/core/recommendation-pick.ts'

const read: RecommendationRead = {
  question: 'q',
  why: 'w',
  options: [
    { op: 'merge', label: 'Merge', outcome: 'merge the PR' },
    { op: 'close-pr', label: 'Close PR', outcome: 'close the pull request' },
  ],
  prBody: 'Opens the release PR with a token.',
  insight: { changes: ['Opens the release PR with a token.'], after: ['The PR merges.'], reason: '3 files; CI is green.', diff: { files: 3, added: 80, removed: 2 } },
}
const answer = (choice: string) => ({ type: 'choice', choice, confidence: 0.9, probabilities: { [choice]: 0.9 } })
const good = { answers: { option: answer('merge'), fits: { type: 'noul', noul: 0.9, confidence: 0.9 }, risk: answer('some'), reversible: answer('not-reversible'), changes: answer('c0'), after: answer('a0') } }
const card = { key: 'pr:o/r#1', presentation: { section: 'needs-you', decision: { question: 'q', why: 'w', options: [], recommendationRead: read } } }

function harness(response: unknown | Error) {
  const bodies: Array<{ questions: Record<string, unknown> }> = []
  const warns: string[] = []
  const picks = createRecommendationPick({
    call: async (body) => { bodies.push(body); await Promise.resolve(); if (response instanceof Error) throw response; return response },
    now: () => 0,
    warn: (m) => warns.push(m),
  })
  return { picks, bodies, warns }
}

describe('the recommendation read keeps the insight', () => {
  it('asks once, and serves the pick and the insight of the one answer', async () => {
    const h = harness(good)
    h.picks.sync([card] as never)
    await h.picks.settled()
    expect(h.bodies).toHaveLength(1)
    expect(Object.keys(h.bodies[0]!.questions)).toEqual(['option', 'fits', 'risk', 'reversible', 'changes', 'after'])
    expect(h.picks.get(read)).toBe('merge')
    expect(h.picks.insight(read)).toEqual({
      changes: 'Opens the release PR with a token. 3 files, +80 −2.',
      risk: { level: 'some', reversible: false, reason: '3 files; CI is green.' },
      after: 'The PR merges.',
    })
  })
  it('leaves every field unset when the call fails, and logs it', async () => {
    const h = harness(new Error('TypeSafe answered 500'))
    h.picks.sync([card] as never)
    await h.picks.settled()
    expect(h.picks.insight(read)).toBeUndefined()
    expect(h.warns.join('\n')).toContain('TypeSafe answered 500')
  })
})
