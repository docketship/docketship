// docketship#57: a card's question names an action and its object. A question with no verb, or of three words or fewer, fails the lint.
import { describe, expect, it } from 'vitest'
import { CLASS_WORDS } from '../../../src/core/decision.js'
import { draftQuestion as draft, questionProblems } from '../../../src/core/question-lint.js'

const draftQuestion = (text: string, subject: string): string => draft(text, subject, CLASS_WORDS)

describe('questionProblems (docketship#57)', () => {
  it.each(['Secret?', 'PR #<N>?', 'Restart OrbStack?', 'Production data. The second Done-when item?'])('the live fragment %j fails', (text) => {
    expect(questionProblems(text)).not.toEqual([])
  })

  it('a question of three words or fewer fails with a word-count problem, even with a verb', () => {
    expect(questionProblems('Restart OrbStack?')).toEqual(['it has 2 words, and a question needs at least 4'])
  })

  it('a question with no verb fails with a verb problem', () => {
    expect(questionProblems('The second Done-when item in the story?')).toEqual(['it names no action'])
  })

  it.each([
    'Merge the change that lets release PRs start their own checks?',
    'Which area basis should the story use?',
    'Copy the projects to the new bucket.',
    'The start failed (exit 1). Try the launch again now?',
    'Is the second Done-when item still wanted?',
    'run `scripts/swap-worktree-venvs.sh --apply` on a real machine, confirm `df -k` free space rose, and decide whether the swap becomes the default.',
  ])('the question %j passes', (text) => {
    expect(questionProblems(text)).toEqual([])
  })

  it('lints the whole question: a sentence with a verb before a short ask carries it', () => {
    expect(questionProblems('Claude recommends posting this reply on PR #40. Post it?')).toEqual([])
  })
})

describe('draftQuestion (docketship#57)', () => {
  const subject = 'story "Send the invite"'

  it('keeps a sentence of the ending that passes the lint, as a question', () => {
    expect(draftQuestion('Production data. Delete the staging copy of the invite table.', subject)).toBe('Delete the staging copy of the invite table?')
  })

  it('adds the subject to a short question that has a verb', () => {
    expect(draftQuestion('Restart OrbStack?', subject)).toBe('Restart OrbStack for story "Send the invite"?')
  })

  it('names the owner-only class words for a bare class tag', () => {
    expect(draftQuestion('Secret?', subject)).toBe('Answer what story "Send the invite" asks about a credential or secret?')
  })

  it('drops a template placeholder it cannot fill', () => {
    expect(draftQuestion('PR #<N>?', subject)).toBe('Answer what story "Send the invite" asks?')
  })

  it('names the fragment as the topic of a fragment with no verb', () => {
    expect(draftQuestion('Production data. The second Done-when item?', subject)).toBe('Answer what story "Send the invite" asks about production data, the second Done-when item?')
  })

  it('every draft passes the lint', () => {
    for (const text of ['Secret?', 'PR #<N>?', 'Restart OrbStack?', 'Production data. The second Done-when item?']) expect(questionProblems(draftQuestion(text, subject))).toEqual([])
  })
})
