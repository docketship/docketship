// docketship#4318: the questions a hub park writes, how they land under `## Parked`, and what the card and the `parked-answer` pick make of them.
import { describe, expect, it } from 'vitest'
import { OWNER_ONLY_DEFAULT, ownerOnlyMatch } from '../../../src/core/answer-pass.js'
import { decisionFor } from '../../../src/core/decision.js'
import { addParkedQuestion, answerBudgetQuestions, answerPostMergeQuestions, budgetQuestion, postMergeAsked, postMergeFixAnswer, postMergeFixText, postMergeQuestion, wakeRepeatQuestion } from '../../../src/core/park-question.js'
import { pickParkedAnswers } from '../../../src/core/parked-answer.js'
import type { Presentation, Row, RowState } from '../../../src/core/model.js'
import { parkedBullets } from '../../../src/core/parked-bullets.js'

const postMerge = postMergeQuestion({ repo: 'acme/widgets', pr: 50, sha: 'merge-sha', what: '3 failed runs' })
const wake = wakeRepeatQuestion({ threadId: 't1', fingerprint: 'abc123def456' })
const budget = budgetQuestion({ spent: 'its hour budget ran out (165.7 of 72 hours)', window: '0-0' })
// The text `park-question-backfill` stores under `## Parked` for a `needs-decision` label that carries no question.
const unwritten = {
  text: 'What does this story wait on? It has carried `needs-decision` since 2026-11-19 (added by someone) with no question written. Options: (a) Read the story and its linked PRs, then write the real question here or remove this one; (b) Leave the story stopped. Claude\'s default: (a), because a flag with no question gives nobody anything to decide.',
}

const card = (detail: string) => {
  const pres = { section: 'needs-you', need: 'answer', label: detail, actions: [{ op: 'answer' }, { op: 'close' }] } as unknown as Presentation
  return decisionFor({ kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail } } as unknown as RowState, pres, { title: 'Example story' })
}
const picks = (detail: string) =>
  pickParkedAnswers({
    rows: [{ key: 'story:acme/widgets#1', kind: 'story', repo: 'acme/widgets', state: { kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'answer', detail } } } as unknown as Row],
    automation: [], queued: () => false, gated: () => true, ownerOnlyOf: () => undefined, ruleVersionOf: () => 'v1',
  })

describe('the budget question', () => {
  it('keeps the grant-a-new-budget card and its answer button', () => {
    const d = card(budget.text)
    expect(d.question).toBe('Grant "Example story" a new budget window? Its hour budget ran out (165.7 of 72 hours).')
    expect(d.options.find((o) => o.op === 'answer')?.label).toBe('Grant a new budget and start a thread')
  })
  it('is owner-only spend, so parked-answer skips it', () => {
    expect(ownerOnlyMatch(budget.text, OWNER_ONLY_DEFAULT)).toBe('spend')
    expect(picks(budget.text)).toEqual([])
  })
})

describe.each([['post-merge', postMerge], ['wake-repeat', wake]])('the %s question', (_name, question) => {
  it('matches no owner-only class, so parked-answer sends it back to its story', () => {
    expect(ownerOnlyMatch(question.text, OWNER_ONLY_DEFAULT)).toBeNull()
    expect(picks(question.text)).toHaveLength(1)
  })
  it('shows two choices with Claude’s recommendation first', () => {
    const d = card(question.text)
    expect(d.question.endsWith('?')).toBe(true)
    expect(d.questions?.[0]?.options).toHaveLength(2)
    expect(d.questions?.[0]?.options[0]?.label).toMatch(/\(Recommended\)$/)
    expect(d.recommendation).not.toBeNull()
  })
})

describe('the question for a label with no known reason', () => {
  it('names when and who, shows choices, and starts no parked-answer launch', () => {
    expect(unwritten.text).toContain('since 2026-11-19')
    expect(unwritten.text).toContain('someone')
    expect(card(unwritten.text).questions?.[0]?.options).toHaveLength(2)
    expect(picks(unwritten.text)).toEqual([])
  })
})

describe('addParkedQuestion', () => {
  const open = (body: string) => (parkedBullets(body) ?? []).filter((b) => !b.answered).map((b) => b.text)

  it('adds a ## Parked section to a body that has none', () => {
    const body = addParkedQuestion('Outcome.\n\n## Done when\n\n- test: x\n', wake)!
    expect(open(body)).toEqual([wake.text])
    expect(body.startsWith('Outcome.\n\n## Done when\n\n- test: x\n\n## Parked\n\n- ')).toBe(true)
  })

  it('adds to the end of an existing section, before the next heading, past a `- None` line', () => {
    const body = addParkedQuestion('## Parked\n\n- None.\n\n## RESUME\n\nPhase: BUILD\n', wake)!
    expect(open(body)).toEqual([wake.text])
    expect(body).toContain('- None.\n- ')
    expect(body.endsWith('-->\n\n## RESUME\n\nPhase: BUILD\n')).toBe(true)
  })

  // MISTAKES.md 2026-11-19: a heading search that matches text inside a bullet cuts the body in the wrong place.
  it('takes only a whole-line heading, not the words inside a bullet', () => {
    const before = '## Related\n\n- #1: its ## Parked cards. agrees\n'
    const body = addParkedQuestion(before, wake)!
    expect(body.startsWith(before)).toBe(true)
    expect(open(body)).toEqual([wake.text])
  })

  it('keeps CRLF bodies readable', () => {
    const body = addParkedQuestion('## Parked\r\n\r\n- Which one?\r\n', wake)!
    expect(open(body)).toEqual(['Which one?', wake.text])
  })

  it('answers null the second time, even after the question moved to ## Answered', () => {
    const body = addParkedQuestion('Outcome.', postMerge)!
    expect(addParkedQuestion(body, postMerge)).toBeNull()
    expect(addParkedQuestion(body.replace('## Parked', '## Answered'), postMerge)).toBeNull()
    expect(addParkedQuestion(body, postMergeQuestion({ repo: 'acme/widgets', pr: 50, sha: 'another-sha', what: '3 failed runs' }))).not.toBeNull()
  })
})

describe('answerBudgetQuestions', () => {
  it('answers every open budget question and nothing else, and answers null when none is open', () => {
    const body = addParkedQuestion(addParkedQuestion('## Parked\n\n- Which one?\n', budget)!, budgetQuestion({ spent: 'its turn budget ran out (50 of 50 turns)', window: '9-1' }))!
    const answered = answerBudgetQuestions(body, 'a new budget window was granted on 2026-11-07.')!
    expect((parkedBullets(answered) ?? []).map((b) => b.answered)).toEqual([false, true, true])
    expect(answerBudgetQuestions(answered, 'again')).toBeNull()
  })
})

// docketship#4512: a closed story's parked bullet names the PR and merge sha it asks about, so the hub finds the `escalated` record for it.
describe('postMergeAsked', () => {
  it('reads the repo, PR and merge sha back from the bullet postMergeQuestion writes', () => {
    expect(postMergeAsked(postMerge.text)).toEqual({ repo: 'acme/widgets', pr: 50, sha: 'merge-sha', what: '3 failed runs' })
  })
  it('returns null for a budget, a wake-repeat and an unwritten question', () => {
    expect([budget.text, wake.text, unwritten.text].map(postMergeAsked)).toEqual([null, null, null])
  })
})

// docketship#4678: a failed post-merge check starts its fix thread; the question it used to park is answered with the first option when a story still carries it.
describe('the post-merge fix thread (docketship#4678)', () => {
  it('names the PR, the merge sha and what the run ended with, and keeps the merge and the story as they are', () => {
    const text = postMergeFixText({ repo: 'acme/widgets', pr: 50, sha: 'merge-sha', what: '3 failed runs' })
    expect(text).toContain('acme/widgets#50')
    expect(text).toContain('`merge-sha`')
    expect(text).toContain('3 failed runs')
    expect(text).toContain('do not revert the merge')
    expect(text).toContain('not reopened')
  })

  it('writes the answer as the question\'s first option with the date the thread started', () => {
    expect(postMergeFixAnswer('2026-11-28T09:30:00.000Z')).toBe('(a) Find the cause and fix it in a new PR: docketship started a fix thread on 2026-11-28.')
  })

  describe('answerPostMergeQuestions', () => {
    const other = postMergeQuestion({ repo: 'acme/widgets', pr: 51, sha: 'other-sha', what: '3 failed runs' })
    const body = `Story.\n\n## Parked\n\n- ${postMerge.text}\n  <!-- docketship:park ${postMerge.id} -->\n- ${other.text}\n  <!-- docketship:park ${other.id} -->\n- ${budget.text}\n  <!-- docketship:park ${budget.id} -->\n\n## RESUME\n\nPhase: BUILD\n`

    it('answers only the bullet of the merge sha it is given', () => {
      const answered = answerPostMergeQuestions(body, postMergeFixAnswer('2026-11-28T09:30:00.000Z'), 'merge-sha')!
      expect((parkedBullets(answered) ?? []).map((b) => b.answered)).toEqual([true, false, false])
      expect(answered.indexOf('Answer: (a) Find the cause')).toBeLessThan(answered.indexOf('docketship:park post-merge acme/widgets#51'))
      expect(answered).toContain('## RESUME\n\nPhase: BUILD')
    })

    it('returns null when the sha has no open bullet or is answered already', () => {
      expect(answerPostMergeQuestions(body, 'x', 'no-such-sha')).toBeNull()
      const answered = answerPostMergeQuestions(body, 'x', 'merge-sha')!
      expect(answerPostMergeQuestions(answered, 'x', 'merge-sha')).toBeNull()
    })
  })
})
