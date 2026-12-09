import { describe, expect, it } from 'vitest'
import { closeIssue } from '../../src/github-writes/issue-actions.js'
import { fakeGitHub, type FakeGitHub } from '../helpers/fakes/github.js'

// E308-314: a story is a GitHub issue, so closing or deleting it closes the issue. gh is faked; no gh binary runs.

function fakeGh(): FakeGitHub {
  return fakeGitHub()
}

const option = { project: '/nonexistent-project-for-tests', id: 'o/r#301', parentId: 'o/r#300', title: 'a story', url: 'https://github.com/o/r/issues/301' }

describe('closeIssue', () => {
  it.each([
    ['done', 'completed'],
    ['dropped', 'not planned'],
  ] as const)('closes the issue as %s with reason %s and opens no PR', async (toStatus, reason) => {
    const gh = fakeGh()
    const result = await closeIssue({ gh }, option, toStatus)
    expect(gh.runs).toEqual([['issue', 'close', '301', '--repo', 'o/r', '--reason', reason]])
    expect(result).toEqual({})
  })

  it('throws naming the option id when the url has no issue number, before any gh call', async () => {
    const gh = fakeGh()
    await expect(closeIssue({ gh }, { ...option, url: 'https://github.com/o/r' }, 'done')).rejects.toThrow(/o\/r#301/)
    expect(gh.runs).toHaveLength(0)
  })
})
