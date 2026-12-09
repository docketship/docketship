// The issues a PR body closes, by GitHub's closing keywords. The hub holds a webhook-opened PR with no GitHub-supplied closing list, so this parse stands in until a full PR read lands.
import { describe, expect, it } from 'vitest'
import { closingIssuesFromBody } from '../../../src/github-mirror/closing-keywords.js'

const REPO = 'acme/app'

describe('closingIssuesFromBody', () => {
  it.each(['close', 'closes', 'closed', 'fix', 'fixes', 'fixed', 'resolve', 'resolves', 'resolved'])('reads "%s #5" as closing 5', (keyword) => {
    expect(closingIssuesFromBody(`${keyword} #5`, REPO)).toEqual([5])
  })

  it('ignores the keyword case', () => {
    expect(closingIssuesFromBody('CLOSES #5\nFixed #6\nrEsOlVeS #7', REPO)).toEqual([5, 6, 7])
  })

  it('reads a colon after the keyword', () => {
    expect(closingIssuesFromBody('Closes: #5', REPO)).toEqual([5])
  })

  it('maps a same-repo owner/repo#N reference to the PR repo, in any letter case', () => {
    expect(closingIssuesFromBody('Closes acme/app#5 and fixes ACME/App#6', REPO)).toEqual([5, 6])
  })

  it('drops a reference to another repo', () => {
    expect(closingIssuesFromBody('Closes other/repo#5', REPO)).toEqual([])
  })

  it('ignores #N with no closing keyword in front of it', () => {
    expect(closingIssuesFromBody('Related to #5, see also #6. Part of #7.', REPO)).toEqual([])
  })

  it('does not read a keyword that is the tail of a longer word', () => {
    expect(closingIssuesFromBody('The prefix #5 and disclose #6', REPO)).toEqual([])
  })

  it('returns each issue once, sorted', () => {
    expect(closingIssuesFromBody('Closes #9\nFixes #3\nResolves #9', REPO)).toEqual([3, 9])
  })

  it('returns nothing for an empty body', () => {
    expect(closingIssuesFromBody('', REPO)).toEqual([])
  })

  it('ignores a keyword inside a fenced code block or inline code', () => {
    const body = ['Closes #1', '```', 'Closes #2', '```', '~~~', 'Fixes #3', '~~~', 'Run `Resolves #4` to see it.'].join('\n')
    expect(closingIssuesFromBody(body, REPO)).toEqual([1])
  })
})
