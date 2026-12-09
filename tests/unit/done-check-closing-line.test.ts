import { describe, expect, it } from 'vitest'
import { doneWhenLineOf } from '../../src/core/done-when-line.js'
import { runDoneCheck, type DoneCheckIo } from '../../src/done-check/done-check.js'
import { GhError } from '../../src/producer/issue-graph/fetch.js'
import { sourceReply } from '../helpers/done-check-source.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { tmpDir } from '../helpers/tmp.js'

// docketship#4700: PR #4259's body lost its `Closes #4240` line. It merged, the story stayed open, and its cmd: items did not run at the merge commit.

const SHA = 'a'.repeat(39) + '1'
const BRANCH = 'story/DCTRUST-7-a-docketship-app-edit'
const NO_ITEMS = 'A rewritten description.\n'
const WITH_ITEM = '## Done when\n\n- `cmd:` `node -v`\n'

interface Pr {
  body: string
  headRefName?: string
  closing?: number[]
  /** What `gh api repos/o/r/issues/7` answers; a thrown error is the call's failure. */
  issue?: { state: string; pull_request?: object } | Error
  /** The `docketship/done-when` status the head already carries. */
  held?: { state: string; description: string }
  issueBody?: string
}

function storyPr(pr: Pr) {
  const calls: string[][] = []
  const ran: string[] = []
  const io: DoneCheckIo = {
    gh: fakeGitHub({ run: (args) => {
      calls.push([...args])
      if (args[0] === 'pr' && args[1] === 'view') {
        return JSON.stringify({ headRefOid: SHA, headRefName: pr.headRefName ?? BRANCH, body: pr.body, closingIssuesReferences: (pr.closing ?? []).map((number) => ({ number })) })
      }
      const source = sourceReply(args, { 7: pr.issueBody ?? NO_ITEMS, 9: pr.body })
      if (source !== null) return source
      if (args[0] === 'api' && args[1] === 'repos/o/r/issues/7') {
        const issue = pr.issue ?? { state: 'open' }
        if (issue instanceof Error) throw issue
        return JSON.stringify(issue)
      }
      if (args[0] === 'api' && args[1] === `repos/o/r/commits/${SHA}/status`) return pr.held === undefined ? '' : `${JSON.stringify(pr.held)}\n`
      return ''
    } }),
    checkout: async () => ({ dir: tmpDir('done-check-closing-line-'), cleanup: async () => {} }),
    exec: async (command) => (ran.push(command), { code: 0, output: 'ok' }),
    nodeBinDir: () => '/usr/bin',
    pathExists: () => false,
    out: () => {},
    err: () => {},
  }
  const statuses = () =>
    calls
      .filter((c) => c[0] === 'api' && c[1] === `repos/o/r/statuses/${SHA}`)
      .map((c) => Object.fromEntries(c.flatMap((a) => (/^(state|context|description)=/.test(a) ? [[a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]] : []))) as { state: string; context: string; description: string })
  const comments = () => calls.filter((c) => c[0] === 'pr' && c[1] === 'comment').map((c) => c[c.indexOf('--body') + 1] ?? '')
  return { io, calls, ran, statuses, comments }
}

const missingLine = <T extends { description: string }>(statuses: T[]) => statuses.filter((s) => s.description.includes('Closes #'))

describe('done-check on a story PR with no closing line (#4700)', () => {
  it.each([
    ['an <EPIC>-N branch', BRANCH],
    ['a bare-number branch', 'story/7-a-docketship-app-edit'],
  ])('posts a red docketship/done-when status that names Closes #N, from %s', async (_name, headRefName) => {
    const { io, statuses, comments } = storyPr({ body: NO_ITEMS, headRefName })

    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)

    expect(statuses()).toHaveLength(1)
    expect(statuses()[0]).toMatchObject({ state: 'failure', context: 'docketship/done-when' })
    expect(statuses()[0]!.description).toContain('`Closes #7`')
    expect(statuses()[0]!.description).toContain('`Refs #7`')
    expect(statuses()[0]!.description.length).toBeLessThanOrEqual(140)
    expect(comments()).toHaveLength(1)
    expect(comments()[0]).toContain('`Closes #7`')
    expect(comments()[0]).toContain('docketship done-check o/r 9')
    // The red row quotes the comment's unmet line.
    expect(doneWhenLineOf(comments())).toBe(statuses()[0]!.description)
  })

  it("does not post the PR body's own passing items as success", async () => {
    const { io, ran, statuses } = storyPr({ body: WITH_ITEM })

    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)

    expect(statuses().map((s) => s.state)).toEqual(['failure'])
    expect(ran).toEqual([])
  })

  it.each([
    ['a Refs line', 'Does half of it.\n\nRefs #7\n'],
    ['a Part of line with prose after it', 'Part of #7. That story stays open until the real fold runs.\n'],
    ['a listed Refs line', '- Refs: #4, o/r#7 (does not close it)\r\n'],
  ])('posts no status about a missing closing line for %s', async (_name, body) => {
    const { io, statuses, comments } = storyPr({ body })

    await runDoneCheck(['o/r', '9'], io)

    expect(statuses()).toEqual([])
    expect(comments()).toEqual([])
  })

  it("runs a Refs PR's own items and posts their result", async () => {
    const { io, statuses } = storyPr({ body: `Refs #7\n\n${WITH_ITEM}` })

    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)

    expect(statuses().map((s) => s.state)).toEqual(['success'])
    expect(missingLine(statuses())).toEqual([])
  })

  it.each([
    ['a Refs line for another issue', 'Refs #8\n'],
    ['a Refs line for the same number in another repo', 'Refs other/repo#7\n'],
    ['a mention in a sentence', 'This PR refs #7 in passing.\n'],
    ['a Refs line inside a code block', '```\nRefs #7\n```\n'],
  ])('still holds %s', async (_name, body) => {
    const { io, statuses } = storyPr({ body })

    await runDoneCheck(['o/r', '9'], io)

    expect(missingLine(statuses()).map((s) => s.state)).toEqual(['failure'])
  })

  it.each([
    // GitHub lists no closing reference for a PR into a branch other than the default one.
    ['the body holds a closing keyword that GitHub does not list', { body: 'Closes #7\n' }],
    ['GitHub lists a closing reference', { body: NO_ITEMS, closing: [7] }],
    ['the branch names no story', { body: NO_ITEMS, headRefName: 'fix/done-check' }],
    ['the story is closed already', { body: NO_ITEMS, issue: { state: 'closed' } }],
    ['the number names a pull request', { body: NO_ITEMS, issue: { state: 'open', pull_request: {} } }],
    ['the number names no issue', { body: NO_ITEMS, issue: new GhError('gh: Not Found (HTTP 404)', '') }],
  ] satisfies Array<[string, Pr]>)('does not hold a PR when %s', async (_name, pr) => {
    const { io, statuses } = storyPr(pr)

    await runDoneCheck(['o/r', '9'], io)

    expect(missingLine(statuses())).toEqual([])
  })

  it('fails the run, and posts nothing, when the story cannot be read', async () => {
    const { io, statuses } = storyPr({ body: NO_ITEMS, issue: new GhError('gh: HTTP 502', '') })

    await expect(runDoneCheck(['o/r', '9'], io)).rejects.toThrow('502')

    expect(statuses()).toEqual([])
  })

  // The red status stays on the head until a run replaces it, and a story with no cmd: item posts none of its own.
  describe('a rerun at the same head once the line is back', () => {
    const heldStatus = async (): Promise<{ state: string; description: string }> => {
      const first = storyPr({ body: NO_ITEMS })
      await runDoneCheck(['o/r', '9'], first.io)
      const { state, description } = first.statuses()[0]!
      return { state, description }
    }

    it.each([
      ['a Closes line', { body: 'Closes #7\n', closing: [7] }],
      ['a Refs line', { body: 'Refs #7\n' }],
    ])('replaces the red status with success when %s leaves no item to run', async (_name, pr) => {
      const { io, statuses } = storyPr({ ...pr, held: await heldStatus() })

      await runDoneCheck(['o/r', '9'], io)

      expect(statuses().map((s) => s.state)).toEqual(['success'])
      expect(missingLine(statuses())).toEqual([])
    })

    it('leaves a status that another run posted', async () => {
      const { io, statuses } = storyPr({ body: 'Closes #7\n', closing: [7], held: { state: 'success', description: '1 passed, 0 failed, 0 unrunnable of 1' } })

      await runDoneCheck(['o/r', '9'], io)

      expect(statuses()).toEqual([])
    })
  })
})
