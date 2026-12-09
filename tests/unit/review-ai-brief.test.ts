// docketship#2349: the brief of the review thread an `ai-review` repo starts on a PR.
import { describe, expect, it } from 'vitest'
import { parseReviewBlock } from '../../src/core/review-standard.js'
import { reviewMessage } from '../../src/templates/briefs.js'
import { ROWS } from '../fixtures/brief/rows.js'

const pr = {
  ...ROWS['review-issue'],
  kind: 'pr' as const,
  title: 'feat: a thing',
  prUrl: 'https://github.com/o/r/pull/12',
  headSha: 'f'.repeat(40),
  holdReason: 'ai review pending',
}

describe('reviewMessage for an ai-review PR', () => {
  const moscow = { ...pr, aiReview: { procedure: 'moscow', levels: ['M', 'S'] } }

  it('names the PR, its head sha, the procedure and the levels that must be resolved', () => {
    const text = reviewMessage(moscow)
    expect(text).toContain('https://github.com/o/r/pull/12')
    expect(text).toContain('f'.repeat(40))
    expect(text).toContain('moscow')
    expect(text).toContain('M, S')
  })

  it('tells the thread to post one comment carrying a docketship:review block, and a valid example block parses', () => {
    const text = reviewMessage(moscow)
    expect(text).toContain('docketship:review')
    const example = /<!-- docketship:review .*? -->/.exec(text)
    expect(example).not.toBeNull()
    const parsed = parseReviewBlock(example![0])
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.block.sha).toBe('f'.repeat(40))
  })

  it('says which dispositions count: fixed, filed as an issue, or won\'t with a reason', () => {
    const text = reviewMessage(moscow)
    expect(text).toMatch(/fixed/)
    expect(text).toMatch(/issue/)
    expect(text).toMatch(/wont/)
  })

  it('names an adversarial procedure\'s severities as written', () => {
    const text = reviewMessage({ ...pr, aiReview: { procedure: 'adversarial', levels: ['critical', 'high'] } })
    expect(text).toContain('adversarial')
    expect(text).toContain('critical, high')
  })

  it('does not use the plain PR review brief, whose answers settle the PR as ready for the owner to mark reviewed', () => {
    expect(reviewMessage(moscow)).not.toContain('mark reviewed in the picker')
  })

  it('keeps the plain PR review brief for a PR with no aiReview', () => {
    expect(reviewMessage(pr)).toContain('The picker holds it in review because')
  })
})
