// docketship#2433: the brief of the Fix thread an `ai-review` repo starts on a PR held on open findings.
import { describe, expect, it } from 'vitest'
import { fixMessage } from '../../src/launch/fix-thread.js'
import { parseReviewBlock } from '../../src/core/review-standard.js'
import { ROWS } from '../fixtures/brief/rows.js'

const SHA = 'f'.repeat(40)
const pr = {
  ...ROWS['review-issue'],
  id: 'pr:o/r#12',
  kind: 'pr' as const,
  title: 'feat: a thing',
  prNumber: 12,
  prUrl: 'https://github.com/o/r/pull/12',
  headRef: 'story/T3-1-a-thing',
  baseRef: 'develop',
  headSha: SHA,
  aiFindings: {
    procedure: 'moscow',
    levels: ['M', 'S'],
    open: [
      { id: 'f1', level: 'M', title: 'the guard skips an empty list' },
      { id: 'f2', level: 'S', title: 'no test for the retry path' },
    ],
  },
}

describe('fixMessage for a PR held on open ai-review findings', () => {
  it('names the PR, its head branch and head sha, and lists each open finding with its id, level and title', async () => {
    const text = await fixMessage(pr, undefined)
    expect(text).toContain('https://github.com/o/r/pull/12')
    expect(text).toContain('story/T3-1-a-thing')
    expect(text).toContain(SHA)
    expect(text).toContain('f1')
    expect(text).toContain('the guard skips an empty list')
    expect(text).toContain('f2')
    expect(text).toContain('no test for the retry path')
  })

  it('tells the thread to push to the PR branch and post one comment ending in an updated block at the new head sha, and its example block parses', async () => {
    const text = await fixMessage(pr, undefined)
    expect(text).toContain('docketship:review')
    expect(text).toMatch(/new head/i)
    const example = /<!-- docketship:review .*? -->/.exec(text)
    expect(example).not.toBeNull()
    const parsed = parseReviewBlock(example![0])
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.block.procedure).toBe('moscow')
  })

  it('does not tell the thread to fix findings outside the listed required set', async () => {
    const text = await fixMessage(pr, undefined)
    expect(text).toMatch(/only the findings listed/i)
  })

  it('keeps the CI Fix brief for a PR with no aiFindings', async () => {
    const { aiFindings: _drop, ...plain } = pr
    const text = await fixMessage(plain, undefined)
    expect(text).toContain('Fix pull request #12')
    expect(text).not.toContain('docketship:review')
  })
})
