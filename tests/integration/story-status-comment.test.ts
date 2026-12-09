import { describe, expect, it } from 'vitest'
import { runIssueStatus } from '../../src/cli/commands/issue-status-cli.js'
import { syncIssueMarker } from '../../src/github-writes/marker-sync.js'
import { storyMarkerOf } from '../../src/producer/common/status-comment.js'
import { FakeIssuesGithub } from '../helpers/fake-issues-gh.js'

// #897: a story's status lives in one bridge-owned comment (`<!-- docketship:status {json} -->`), so a machine write never PATCHes the issue body.

const REPO = 'acme/widgets'
const BODY = '## Done when\n- x\n\n## Parked\n- first question\n'
const NOW = new Date('2026-10-26T12:00:00.000Z')

function setup(body = BODY, state: 'open' | 'closed' = 'open') {
  const github = new FakeIssuesGithub()
  const issue = github.add({ repo: REPO, number: 5, state, stateReason: state === 'closed' ? 'completed' : null, body })
  const statusOf = (): string | null => {
    const parsed = storyMarkerOf(issue.body, issue.comments!.map((c) => c.body))
    return parsed.kind === 'valid' ? parsed.status : null
  }
  const io = { gh: github.gh, out: () => {}, err: () => {}, now: () => NOW }
  return { github, issue, statusOf, io }
}

describe('issue-status writes the status comment', () => {
  it('posts one docketship:status comment and leaves the body and its conductor marker untouched', () => {
    const { github, issue, statusOf, io } = setup()
    expect(runIssueStatus([REPO, '5', 'needs-input', 'which DB?'], io)).toBe(0)
    expect(issue.body).toBe(BODY)
    expect(github.patches).toHaveLength(0)
    expect(github.statusComments(REPO, 5)).toHaveLength(1)
    expect(statusOf()).toBe('needs-input')
  })

  it('edits the same comment on a second write instead of posting another', () => {
    const { github, statusOf, io } = setup()
    runIssueStatus([REPO, '5', 'needs-input', 'which DB?'], io)
    runIssueStatus([REPO, '5', 'active'], io)
    expect(github.statusComments(REPO, 5)).toHaveLength(1)
    expect(statusOf()).toBe('active')
  })

  it('writes nothing when the status is already what the comment says', () => {
    const { github, io } = setup()
    runIssueStatus([REPO, '5', 'active'], io)
    const writes = github.writes.length
    runIssueStatus([REPO, '5', 'active'], io)
    expect(github.writes).toHaveLength(writes)
  })
})

describe('a human body edit during a bridge write survives', () => {
  it('keeps a ## Parked bullet added between the bridge read and its write', async () => {
    const { github, issue, statusOf } = setup(`${BODY}<!-- conductor: {"status":"active"} -->\n`, 'closed')
    github.beforeWrite = () => {
      issue.body = `${issue.body}- second question, added by a thread mid-sync\n`
      github.beforeWrite = null
    }
    expect(await syncIssueMarker(github.gh, REPO, 5)).toBe('done')
    expect(issue.body).toContain('- second question, added by a thread mid-sync')
    expect(github.patches).toHaveLength(0)
    expect(statusOf()).toBe('done')
  })
})
