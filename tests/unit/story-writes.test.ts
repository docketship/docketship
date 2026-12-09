// #313 reopenStory failure paths (reqts/row-lifecycle.md §5.1). The success paths are asserted through the route in tests/integration/row-actions-effects.test.ts.
import { describe, expect, it } from 'vitest'
import { FakeIssuesGithub } from '../helpers/fake-issues-gh.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { reopenStory } from '../../src/github-writes/story-writes.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const option = { id: 'acme/widgets#5', url: 'https://github.com/acme/widgets/issues/5', project: '/tmp/widgets' }

function setup(body: string) {
  // #897: the issue is a FakeIssuesGithub issue; `statuses` holds the first line of every status comment written, and the body is never PATCHed.
  const github = new FakeIssuesGithub()
  const issue = github.add({ repo: 'acme/widgets', number: 5, state: 'open', stateReason: null, body })
  return {
    deps: { gh: github.gh, now: () => NOW },
    calls: github.calls,
    github,
    issue,
    /** Read after the action under test ran: the first line of every status comment written. */
    statuses: () => github.statusWrites.map((text) => text.split('\n')[0]),
  }
}

describe('reopenStory', () => {
  it('does not write the marker when the reopen fails', async () => {
    const { deps, github } = setup('Story\n')
    deps.gh = fakeGitHub({
      run: () => {
        throw new Error('gh: HTTP 403')
      },
    })
    await expect(reopenStory(deps, option)).rejects.toThrow('HTTP 403')
    expect(github.statusWrites).toEqual([])
  })

  it('names the option when it has no issue url', async () => {
    const { deps } = setup('')
    await expect(reopenStory(deps, { id: 'local:x', url: undefined, project: '/p' })).rejects.toThrow('local:x')
  })
})
