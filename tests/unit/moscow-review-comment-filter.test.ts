// docketship#5403: the review-moscow-pr brief finds the App's review comment with a `--jq` filter. This runs that filter, as the brief prints it,
// through the real `jq` on a GitHub-shaped comments payload. The App's comments open with the `🤖 docketship · <model>` marker line, so a filter
// anchored on the body's first character finds none of them and every round creates a new comment.
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { reviewMessage } from '../../src/templates/briefs.js'
import { ROWS } from '../fixtures/brief/rows.js'
import { tmpDir } from '../helpers/tmp.js'

const HEAD = 'abc1234def5678abc1234def5678abc1234def56'

const brief = reviewMessage({
  ...ROWS['review-issue'],
  kind: 'pr',
  title: 'feat: a thing',
  prUrl: 'https://github.com/o/r/pull/12',
  headSha: HEAD,
  prState: 'fix',
  moscowReview: true,
})

/** The `--jq` program of the brief's step 4 read, as the thread would paste it. */
function stepFourFilter(text: string): string {
  const filter = /gh api repos\/o\/r\/issues\/12\/comments --paginate --jq '([^']+)'/.exec(text)?.[1]
  if (filter === undefined) throw new Error('the brief prints no step 4 comments read')
  return filter
}

const comments = [
  { id: 1, user: { login: 'a-reviewer', type: 'User' }, body: '## MoSCoW review\nIndependent review: Claude over 1111111.\nWon\'t: x' },
  { id: 2, user: { login: 'docketship[bot]', type: 'Bot' }, body: '🤖 docketship · Claude Sonnet 5.5\n\n## MoSCoW review\nIndependent review: Claude over 2222222.\nWon\'t: x' },
  { id: 3, user: { login: 'docketship[bot]', type: 'Bot' }, body: 'docketship done-check at `3333333` (Node 24): 1 passed, 0 failed, 0 unrunnable of 1' },
  { id: 4, user: { login: 'docketship[bot]', type: 'Bot' }, body: '## MoSCoW review\nIndependent review: Claude over 4444444.\nWon\'t: x' },
]

describe('docketship#5403: the brief\'s comment filter, run through the real jq', () => {
  it('prints the App\'s review comments, marker line or not, and no person\'s comment or other App comment', () => {
    const file = join(tmpDir('moscow-filter-'), 'comments.json')
    writeFileSync(file, JSON.stringify(comments))
    const out = execFileSync('jq', ['-c', stepFourFilter(brief), file], { encoding: 'utf8' })
    const ids = out.trim().split('\n').map((line) => (JSON.parse(line) as { id: number }).id)
    expect(ids).toEqual([2, 4])
  })
})

describe('docketship#5404: the brief re-reads the PR head before it posts', () => {
  it('reads headRefOid right before posting and posts nothing when someone else moved the head', () => {
    expect(brief).toContain('gh pr view https://github.com/o/r/pull/12 --json headRefOid --jq .headRefOid')
    expect(brief).toMatch(new RegExp(`When it is neither ${HEAD} nor a commit this thread pushed in step 3[^.]*: post nothing, skip step 7`))
  })

  it('puts the head read before both post commands', () => {
    const read = brief.indexOf('--json headRefOid')
    expect(read).toBeGreaterThan(-1)
    expect(read).toBeLessThan(brief.indexOf('-X PATCH -F body=@<file>'))
    expect(read).toBeLessThan(brief.indexOf('gh pr comment https://github.com/o/r/pull/12 --body-file'))
  })
})
