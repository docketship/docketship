// docketship#5181: the MoSCoW review brief and the `gh-app-write` hook (#5132) must agree on how the thread posts its comment.
import { describe, expect, it } from 'vitest'
import { evaluateGhAppWrite } from '../../src/hooks/gh-app-write.js'
import { reviewMessage } from '../../src/templates/briefs.js'
import { ROWS } from '../fixtures/brief/rows.js'

const HEAD = 'abc1234def5678abc1234def5678abc1234def56'
const pr = {
  ...ROWS['review-issue'],
  kind: 'pr' as const,
  title: 'feat: a thing',
  prUrl: 'https://github.com/o/r/pull/12',
  headSha: HEAD,
  prState: 'fix' as const,
  moscowReview: true as const,
}

/** Every backticked span of the rendered brief that is a `gh` comment or edit write. */
function ghWriteCommands(text: string): string[] {
  return [...text.matchAll(/`([^`]*\bgh\s+(?:pr|issue)\s+(?:comment|edit)\b[^`]*)`/g)].map((match) => match[1] ?? '')
}

describe('the MoSCoW review brief against the gh-app-write hook', () => {
  const text = reviewMessage(pr)

  it('names a comment command, so the check below has something to run', () => {
    expect(ghWriteCommands(text)).toEqual([expect.stringContaining('gh pr comment https://github.com/o/r/pull/12 --body-file')])
  })

  it('tells the thread to post with a command that gh-app-write allows', () => {
    for (const command of ghWriteCommands(text)) {
      expect(evaluateGhAppWrite(command), `the hook denies the brief's own command: ${command}`).toEqual({ kind: 'allow' })
    }
  })

  it('does not order the thread to post without GH_TOKEN, which the hook denies', () => {
    expect(text).not.toMatch(/do not set `?GH_TOKEN/i)
    expect(text).not.toMatch(/env -u GH_TOKEN/)
  })

  // docketship#5403: the edit is a `gh api ... -X PATCH`, a write the hook also gates on an App token.
  it('tells the thread to edit with a gh api PATCH that gh-app-write allows, and denies the same PATCH with no GH_TOKEN', () => {
    const patch = [...text.matchAll(/`([^`]*\bgh api repos\/o\/r\/issues\/comments\/<id> -X PATCH[^`]*)`/g)].map((match) => match[1] ?? '')
    expect(patch).toHaveLength(1)
    const command = patch[0] ?? ''
    expect(evaluateGhAppWrite(command)).toEqual({ kind: 'allow' })
    expect(evaluateGhAppWrite('gh api repos/o/r/issues/comments/<id> -X PATCH -F body=@file').kind).toBe('deny')
  })
})
