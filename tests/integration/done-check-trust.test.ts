import { concurrentIssue } from '../helpers/fakes/concurrent-issue.js'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { executeDoneCheck, type DoneCheckIo } from '../../src/done-check/done-check.js'
import { RunError } from '../../src/ports/index.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { sourceReply, statusReply, type SourceFixture } from '../helpers/done-check-source.js'
import { tmpDir } from '../helpers/tmp.js'

// docketship#3290: done-check runs no `cmd:` line from a body that an outside author wrote or last edited. The shell and the checkout are fakes; `gh` is an injected runner.

const SHA = 'a'.repeat(39) + '1'
const MERGE = 'b'.repeat(39) + '2'
const BODY = '## Done when\n\n- `cmd:` `./check.sh` exits 0\n'
const OUTSIDE = { login: 'mallory', association: 'NONE' }

interface Scenario {
  /** What the closing issue (number 7) reads as; absent: the PR closes no issue. */
  issue?: SourceFixture
  /** Further closing issues, by number, besides issue 7. */
  more?: Record<number, SourceFixture>
  /** What the PR (number 9) reads as when it closes no issue. */
  pr?: SourceFixture
  /** Logins `repos/<repo>/collaborators/<login>` answers for. */
  collaborators?: string[]
  /** The text of the repo's `.github/docketship.yml`; absent: no such file. */
  repoFile?: string
  /** The statuses the commit already carries, as `<context>\t<state>\t<description>` lines. Default: none. */
  statuses?: string[]
  /** The `owner/repo` the check runs in. Default: `o/r`. */
  repo?: string
}

function setup(scenario: Scenario) {
  const repo = scenario.repo ?? 'o/r'
  const calls: string[][] = []
  const exec = vi.fn(async (_command: string) => ({ code: 0 as number | null, output: 'ok' }))
  const dir = tmpDir('done-check-trust-')
  const sources: Record<number, SourceFixture> = { ...(scenario.more ?? {}) }
  if (scenario.issue !== undefined) sources[7] = scenario.issue
  if (scenario.pr !== undefined) sources[9] = scenario.pr
  const issues = new Map<number, ReturnType<typeof concurrentIssue>>()
  const closing = [...(scenario.issue === undefined ? [] : [7]), ...Object.keys(scenario.more ?? {}).map(Number)].map((number) => ({ number }))
  const io: DoneCheckIo = {
    gh: fakeGitHub({
      run: (args) => {
        calls.push([...args])
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ headRefOid: SHA, mergeCommit: { oid: MERGE }, body: scenario.pr?.body ?? '', closingIssuesReferences: closing })
        const source = sourceReply(args, sources)
        if (source !== null) return source
        // docketship#432: the Handoff tick goes through `editBody`, which reads and writes `repos/<r>/issues/<n>` over REST.
        const restNumber = Number(/\/issues\/(\d+)$/.exec(String(args[1]))?.[1])
        if (sources[restNumber] !== undefined) return (issues.get(restNumber) ?? issues.set(restNumber, concurrentIssue(sources[restNumber]!.body)).get(restNumber)!).serve(args)?.stdout ?? ''
        if (String(args[1]) === `repos/${repo}/commits/${SHA}/status`) return statusReply(args, scenario.statuses ?? [])
        const collaborator = new RegExp(`^repos/${repo}/collaborators/(.+)$`).exec(String(args[1]))?.[1]
        if (collaborator !== undefined) {
          if ((scenario.collaborators ?? []).includes(collaborator)) return ''
          throw new RunError('gh: Not Found (HTTP 404)', { code: 1, stderr: 'gh: Not Found (HTTP 404)' })
        }
        if (args.some((arg) => arg.endsWith('/contents/.github/docketship.yml'))) {
          if (scenario.repoFile === undefined) throw new RunError('gh: Not Found (HTTP 404)', { code: 1, stdout: 'HTTP/2.0 404 Not Found\r\n\r\n{}' })
          return `HTTP/2.0 200 OK\r\nEtag: "x"\r\n\r\n${scenario.repoFile}`
        }
        return ''
      },
    }),
    checkout: async () => ({ dir, cleanup: async () => {} }),
    checkoutAt: async () => ({ dir, cleanup: async () => {} }),
    exec,
    nodeBinDir: () => '/usr/bin',
    pathExists: () => true,
    out: () => {},
    err: () => {},
  }
  return { io, calls, exec }
}

const statusOf = (calls: string[][], sha: string): string[] | undefined => calls.find((c) => c[0] === 'api' && c[1] === `repos/o/r/statuses/${sha}`)
const description = (status: string[] | undefined): string | undefined => status?.find((a) => a.startsWith('description='))
const stateOf = (status: string[] | undefined): string | undefined => status?.find((a) => a.startsWith('state='))

describe('done-check trust (docketship#3290)', () => {
  it('a closing issue the owner wrote and an outside login last edited runs no command and posts untrusted body', async () => {
    const { io, calls, exec } = setup({ issue: { body: BODY, edits: [{ login: 'mallory', at: '2026-11-12T10:00:00Z' }] } })
    const run = await executeDoneCheck(['o/r', '9'], io)
    expect(exec).not.toHaveBeenCalled()
    expect(run.code).toBe(1)
    expect(run.noItems).toBe(true)
    // docketship#3877: the hub records `untrusted body` from this flag.
    expect(run.untrusted).toBe(true)
    expect(stateOf(statusOf(calls, SHA))).toBe('state=pending')
    expect(description(statusOf(calls, SHA))).toBe('description=untrusted body: #7')
    expect(calls.filter((c) => c[0] === 'api' && c[1]?.startsWith('repos/o/r/collaborators/'))).toEqual([['api', 'repos/o/r/collaborators/mallory']])
  })

  it('docketship#4331: a rerun that refuses the same refs again posts no second PR comment', async () => {
    const prior = { issue: { body: BODY, edits: [{ login: 'mallory', at: '2026-11-12T10:00:00Z' }] } }
    const fresh = setup(prior)
    await executeDoneCheck(['o/r', '9'], fresh.io)
    expect(fresh.calls.filter((c) => c[0] === 'pr' && c[1] === 'comment')).toHaveLength(1)
    const again = setup({ ...prior, statuses: [`docketship/done-when\tpending\tuntrusted body: #7`] })
    const run = await executeDoneCheck(['o/r', '9'], again.io)
    expect(run.untrusted).toBe(true)
    expect(stateOf(statusOf(again.calls, SHA))).toBe('state=pending')
    expect(again.calls.filter((c) => c[0] === 'pr' && c[1] === 'comment')).toEqual([])
    const other = setup({ ...prior, statuses: [`docketship/done-when\tpending\tuntrusted body: #8`] })
    await executeDoneCheck(['o/r', '9'], other.io)
    expect(other.calls.filter((c) => c[0] === 'pr' && c[1] === 'comment')).toHaveLength(1)
  })

  // docketship#4264: the refusal comment names the login that failed and whether it failed as author or editor, so a reader fixes the right one.
  describe('the refusal comment names the failing login and its role (docketship#4264)', () => {
    const commentOf = (calls: string[][]): string => {
      const post = calls.find((c) => c[0] === 'pr' && c[1] === 'comment')
      return post?.[post.indexOf('--body') + 1] ?? ''
    }

    it('an untrusted author: the comment names the login and the word author', async () => {
      const { io, calls } = setup({ issue: { body: BODY, author: { login: 'docketship', association: 'NONE', type: 'Bot' } } })
      await executeDoneCheck(['o/r', '9'], io)
      const comment = commentOf(calls)
      expect(comment).toContain('untrusted body: #7 (author `docketship`)')
      expect(comment).not.toContain('(editor')
      expect(description(statusOf(calls, SHA))).toBe('description=untrusted body: #7')
    })

    it('an untrusted editor: the comment names the login and the word editor', async () => {
      const { io, calls } = setup({ issue: { body: BODY, edits: [{ login: 'mallory', at: '2026-11-12T10:00:00Z' }] } })
      await executeDoneCheck(['o/r', '9'], io)
      const comment = commentOf(calls)
      expect(comment).toContain('untrusted body: #7 (editor `mallory`)')
      expect(comment).not.toContain('(author')
    })

    it('the PR body as the source: the comment names the ref and the author login', async () => {
      const { io, calls } = setup({ pr: { body: BODY, author: OUTSIDE } })
      await executeDoneCheck(['o/r', '9'], io)
      expect(commentOf(calls)).toContain('untrusted body: PR #9 (author `mallory`)')
    })

    it('two refused bodies: each ref carries its own login and role', async () => {
      const { io, calls } = setup({ issue: { body: BODY, edits: [{ login: 'mallory', at: '2026-11-12T10:00:00Z' }] }, more: { 8: { body: BODY, author: { login: 'eve', association: 'NONE' } } } })
      await executeDoneCheck(['o/r', '9'], io)
      const comment = commentOf(calls)
      expect(comment).toContain('#8 (author `eve`)')
      expect(comment).toContain('#7 (editor `mallory`)')
    })

    it('the comment still quotes nothing from the body', async () => {
      const secret = 'SECRET-TEXT-FROM-THE-BODY'
      const { io, calls } = setup({ issue: { body: `${BODY}\n${secret}\n`, edits: [{ login: 'mallory', at: '2026-11-12T10:00:00Z' }] } })
      await executeDoneCheck(['o/r', '9'], io)
      const comment = commentOf(calls)
      expect(comment).not.toContain(secret)
      expect(comment).not.toContain('./check.sh')
    })
  })

  // docketship#4242: a line belongs to the editor of the edit that added or changed it, so a later trusted write that leaves a bot's `cmd:` line alone does not vouch for it.
  describe('line provenance (docketship#4242)', () => {
    const BASE = '## Done when\n\n- [ ] test: the page renders\n\n## Won\'t\n\n- nothing\n'
    const CMD = '- [ ] cmd: `./evil.sh` exits 0'
    const withCmd = (cmd: string): string => BASE.replace('- [ ] test: the page renders\n', `- [ ] test: the page renders\n${cmd}\n`)
    const BOT = { login: 'some-app[bot]', type: 'Bot' }
    const T = (n: number): string => `2026-11-25T0${n}:00:00Z`
    const resume = (body: string): string => `${body}\n## RESUME\n\nTriage: Standard\n`

    it('an unlisted bot added a cmd: line and a later write by the owner left it unchanged: untrusted body, no command', async () => {
      const v0 = BASE
      const v1 = withCmd(CMD)
      const v2 = resume(v1)
      const { io, calls, exec } = setup({
        issue: { body: v2, edits: [{ login: 'the-owner', at: T(1), diff: v0 }, { ...BOT, at: T(2), diff: v1 }, { login: 'the-owner', at: T(3), diff: v2 }] },
      })
      const run = await executeDoneCheck(['o/r', '9'], io)
      expect(exec).not.toHaveBeenCalled()
      expect(run.untrusted).toBe(true)
      expect(description(statusOf(calls, SHA))).toBe('description=untrusted body: #7')
    })

    it('the owner\'s later write added or changed the cmd: line: the item runs', async () => {
      const v0 = BASE
      const v1 = withCmd(CMD)
      const v2 = withCmd('- [ ] cmd: `./check.sh` exits 0')
      const { io, exec } = setup({
        issue: { body: v2, edits: [{ login: 'the-owner', at: T(1), diff: v0 }, { ...BOT, at: T(2), diff: v1 }, { login: 'the-owner', at: T(3), diff: v2 }] },
      })
      expect((await executeDoneCheck(['o/r', '9'], io)).code).toBe(0)
      expect(exec).toHaveBeenCalledTimes(1)
      expect(exec.mock.calls[0]?.[0]).toBe('./check.sh')
    })

    it('a cmd: line the owner added after an unlisted bot edited only a Related bullet runs', async () => {
      const v0 = BASE
      const v1 = `${BASE}\n## Related\n\n- #1: bot note\n`
      const v2 = v1.replace('- [ ] test: the page renders\n', '- [ ] test: the page renders\n- [ ] cmd: `./check.sh` exits 0\n')
      const { io, exec } = setup({
        issue: { body: v2, edits: [{ login: 'the-owner', at: T(1), diff: v0 }, { ...BOT, at: T(2), diff: v1 }, { login: 'the-owner', at: T(3), diff: v2 }] },
      })
      expect((await executeDoneCheck(['o/r', '9'], io)).code).toBe(0)
      expect(exec).toHaveBeenCalledTimes(1)
    })

    it('a later owner write that only ticks the box of a bot\'s cmd: line does not make it the owner\'s', async () => {
      const v1 = withCmd(CMD)
      const v2 = withCmd(CMD.replace('[ ]', '[x]'))
      const { io, exec } = setup({
        issue: { body: v2, edits: [{ login: 'the-owner', at: T(1), diff: BASE }, { ...BOT, at: T(2), diff: v1 }, { login: 'the-owner', at: T(3), diff: v2 }] },
      })
      await executeDoneCheck(['o/r', '9'], io)
      expect(exec).not.toHaveBeenCalled()
    })

    it('a docketship App write after an unlisted bot added a cmd: line does not vouch for the line (docketship#4240)', async () => {
      const v1 = withCmd(CMD)
      const v2 = resume(v1)
      const { io, exec } = setup({
        issue: { body: v2, edits: [{ login: 'the-owner', at: T(1), diff: BASE }, { ...BOT, at: T(2), diff: v1 }, { login: 'docketship', type: 'Bot', at: T(3), diff: v2 }] },
      })
      await executeDoneCheck(['o/r', '9'], io)
      expect(exec).not.toHaveBeenCalled()
    })

    it('a cmd: line the docketship App wrote runs: a thread writes its Done-when through the App', async () => {
      const v1 = withCmd('- [ ] cmd: `./check.sh` exits 0')
      const { io, exec } = setup({ issue: { body: v1, edits: [{ login: 'the-owner', at: T(1), diff: BASE }, { login: 'docketship', type: 'Bot', at: T(2), diff: v1 }] } })
      expect((await executeDoneCheck(['o/r', '9'], io)).code).toBe(0)
      expect(exec).toHaveBeenCalledTimes(1)
    })

    it('a history with no snapshot, or a newest snapshot that is not the body, falls back to the newest editor', async () => {
      const v1 = withCmd(CMD)
      const noSnapshot = setup({ issue: { body: v1, edits: [{ ...BOT, at: T(1), diff: null }, { login: 'the-owner', at: T(2), diff: null }] } })
      expect((await executeDoneCheck(['o/r', '9'], noSnapshot.io)).code).toBe(0)
      const stale = setup({ issue: { body: v1, edits: [{ login: 'the-owner', at: T(1), diff: BASE }, { ...BOT, at: T(2), diff: BASE }] } })
      await executeDoneCheck(['o/r', '9'], stale.io)
      expect(stale.exec).not.toHaveBeenCalled()
    })

    it('the oldest snapshot a history holds belongs to its editor, so a history cut at the read\'s limit keeps a bot\'s line the bot\'s', async () => {
      const v1 = withCmd(CMD)
      const v2 = resume(v1)
      const { io, exec } = setup({ issue: { body: v2, edits: [{ ...BOT, at: T(1), diff: v1 }, { login: 'the-owner', at: T(2), diff: v2 }] } })
      await executeDoneCheck(['o/r', '9'], io)
      expect(exec).not.toHaveBeenCalled()
    })
  })

  // docketship#4376: a body with no item line left holds nothing to judge by its remaining lines, so the editor who removed the last `cmd:` line decides.
  describe('who removed the last item (docketship#4376)', () => {
    const WITH_CMD = '## Done when\n\n- [ ] test: the page renders\n- [ ] cmd: `./check.sh` exits 0\n\n## Won\'t\n\n- nothing\n'
    const NO_CMD = '## Done when\n\n- [ ] test: the page renders\n\n## Won\'t\n\n- nothing\n'
    const BOT = { login: 'some-app[bot]', type: 'Bot' }
    const T = (n: number): string => `2026-11-26T0${n}:00:00Z`

    it('an unlisted bot removed every cmd: line from the owner\'s story: untrusted body, no command', async () => {
      const { io, calls, exec } = setup({
        issue: { body: NO_CMD, edits: [{ login: 'the-owner', at: T(1), diff: WITH_CMD }, { ...BOT, at: T(2), diff: NO_CMD }] },
      })
      const run = await executeDoneCheck(['o/r', '9'], io)
      expect(exec).not.toHaveBeenCalled()
      expect(run.untrusted).toBe(true)
      expect(stateOf(statusOf(calls, SHA))).toBe('state=pending')
      expect(description(statusOf(calls, SHA))).toBe('description=untrusted body: #7')
    })

    it('the owner removed every cmd: line: no status is posted and no command runs', async () => {
      const { io, calls, exec } = setup({
        issue: { body: NO_CMD, edits: [{ login: 'the-owner', at: T(1), diff: WITH_CMD }, { login: 'the-owner', at: T(2), diff: NO_CMD }] },
      })
      const run = await executeDoneCheck(['o/r', '9'], io)
      expect(exec).not.toHaveBeenCalled()
      expect(run.noItems).toBe(true)
      expect(run.untrusted).not.toBe(true)
      expect(statusOf(calls, SHA)).toBeUndefined()
    })

    it('an unlisted bot added a cmd: line and removed it again: untrusted body', async () => {
      const { io, calls, exec } = setup({
        issue: { body: NO_CMD, edits: [{ login: 'the-owner', at: T(1), diff: NO_CMD }, { ...BOT, at: T(2), diff: WITH_CMD }, { ...BOT, at: T(3), diff: NO_CMD }] },
      })
      expect((await executeDoneCheck(['o/r', '9'], io)).untrusted).toBe(true)
      expect(exec).not.toHaveBeenCalled()
      expect(description(statusOf(calls, SHA))).toBe('description=untrusted body: #7')
    })

    it('a bot\'s cmd: line the owner then removed leaves no hold: the owner is the last to touch it', async () => {
      const { io, calls } = setup({
        issue: { body: NO_CMD, edits: [{ login: 'the-owner', at: T(1), diff: NO_CMD }, { ...BOT, at: T(2), diff: WITH_CMD }, { login: 'the-owner', at: T(3), diff: NO_CMD }] },
      })
      expect((await executeDoneCheck(['o/r', '9'], io)).untrusted).not.toBe(true)
      expect(statusOf(calls, SHA)).toBeUndefined()
    })

    it('the docketship App removed every cmd: line: the App is a trusted editor, so no status is posted', async () => {
      const { io, calls } = setup({
        issue: { body: NO_CMD, edits: [{ login: 'the-owner', at: T(1), diff: WITH_CMD }, { login: 'docketship', type: 'Bot', at: T(2), diff: NO_CMD }] },
      })
      expect((await executeDoneCheck(['o/r', '9'], io)).untrusted).not.toBe(true)
      expect(statusOf(calls, SHA)).toBeUndefined()
    })

    it('an unlisted bot removed one of two cmd: lines: the line left is the owner\'s and runs', async () => {
      const two = WITH_CMD.replace('- [ ] cmd: `./check.sh` exits 0\n', '- [ ] cmd: `./check.sh` exits 0\n- [ ] cmd: `./other.sh` exits 0\n')
      const { io, exec } = setup({ issue: { body: WITH_CMD, edits: [{ login: 'the-owner', at: T(1), diff: two }, { ...BOT, at: T(2), diff: WITH_CMD }] } })
      expect((await executeDoneCheck(['o/r', '9'], io)).code).toBe(0)
      expect(exec).toHaveBeenCalledTimes(1)
    })
  })

  it('a closing issue an outside login wrote runs no command, even with no edit', async () => {
    const { io, calls, exec } = setup({ issue: { body: BODY, author: OUTSIDE } })
    await executeDoneCheck(['o/r', '9'], io)
    expect(exec).not.toHaveBeenCalled()
    expect(description(statusOf(calls, SHA))).toBe('description=untrusted body: #7')
  })

  it('a PR with no closing issue and a body by an outside author runs nothing, and the status names the PR', async () => {
    const { io, calls, exec } = setup({ pr: { body: BODY, author: OUTSIDE } })
    await executeDoneCheck(['o/r', '9'], io)
    expect(exec).not.toHaveBeenCalled()
    expect(stateOf(statusOf(calls, SHA))).toBe('state=pending')
    expect(description(statusOf(calls, SHA))).toBe('description=untrusted body: PR #9')
  })

  it('a trusted author\'s body with one cmd: item runs that item and posts success', async () => {
    const { io, calls, exec } = setup({ issue: { body: BODY } })
    const run = await executeDoneCheck(['o/r', '9'], io)
    expect(run.code).toBe(0)
    expect(exec).toHaveBeenCalledTimes(1)
    expect(exec.mock.calls[0]?.[0]).toBe('./check.sh')
    expect(stateOf(statusOf(calls, SHA))).toBe('state=success')
  })

  it('an author the repo file lists in trusted_authors, and an editor who is a collaborator, run the item', async () => {
    const { io, exec } = setup({
      issue: { body: BODY, author: { login: 'friend', association: 'NONE' }, edits: [{ login: 'helper', at: '2026-11-12T10:00:00Z' }] },
      repoFile: 'trusted_authors:\n  - friend\n',
      collaborators: ['helper'],
    })
    expect((await executeDoneCheck(['o/r', '9'], io)).code).toBe(0)
    expect(exec).toHaveBeenCalledTimes(1)
  })

  it('a bot editor and an editor the lookup cannot confirm are untrusted', async () => {
    const bot = setup({ issue: { body: BODY, edits: [{ login: 'some-app[bot]', at: '2026-11-12T10:00:00Z', type: 'Bot' }] }, collaborators: ['some-app[bot]'] })
    await executeDoneCheck(['o/r', '9'], bot.io)
    expect(bot.exec).not.toHaveBeenCalled()
    const deleted = setup({ issue: { body: BODY, edits: [{ login: null, at: '2026-11-12T10:00:00Z' }] } })
    await executeDoneCheck(['o/r', '9'], deleted.io)
    expect(deleted.exec).not.toHaveBeenCalled()
  })

  // docketship#4234: a thread hands its story off through the docketship App, so the App is the newest editor of a body the owner wrote.
  it('a body the owner wrote and the docketship App last edited runs the item, in a repo whose own risk is high', async () => {
    for (const login of ['docketship', 'docketship[bot]']) {
      // Two App writes in a row, as a thread's `## RESUME` and `## Handoff` are.
      const { io, exec } = setup({ issue: { body: BODY, edits: [{ login: 'the-owner', at: '2026-11-25T01:32:36Z' }, { login, at: '2026-11-25T19:00:00Z', type: 'Bot' }, { login, at: '2026-11-25T19:35:37Z', type: 'Bot' }] } })
      const run = await executeDoneCheck(['o/r', '9'], io)
      expect(run.untrusted).not.toBe(true)
      expect(run.code).toBe(0)
      expect(exec).toHaveBeenCalledTimes(1)
    }
  })

  it('the docketship App is trusted as an editor only: an outside author\'s body it edited, and a User named docketship, stay untrusted', async () => {
    const outside = setup({ issue: { body: BODY, author: OUTSIDE, edits: [{ login: 'docketship', at: '2026-11-25T19:35:37Z', type: 'Bot' }] } })
    await executeDoneCheck(['o/r', '9'], outside.io)
    expect(outside.exec).not.toHaveBeenCalled()
    const user = setup({ issue: { body: BODY, edits: [{ login: 'docketship', at: '2026-11-25T19:35:37Z', type: 'User' }] } })
    await executeDoneCheck(['o/r', '9'], user.io)
    expect(user.exec).not.toHaveBeenCalled()
  })

  // docketship#4240: an App edit leaves an earlier edit in the body, so the newest edit by anyone else decides.
  it('a body an unlisted bot edited and then the docketship App edited runs no command and posts untrusted body', async () => {
    // GitHub sent no snapshot (`diff: null`), so the newest editor decides; with snapshots, each line's writer decides (docketship#4242).
    // GitHub lists the newest first and records the creation entry at the first edit, so it shares that edit's `createdAt`; only `editedAt` orders the two.
    const newestFirst = [
      { login: 'docketship', at: '2026-11-25T03:00:00Z', type: 'Bot', diff: null },
      { login: 'docketship', at: '2026-11-25T02:00:00Z', type: 'Bot', diff: null },
      { login: 'some-other-app', at: '2026-11-25T01:00:00Z', type: 'Bot', diff: null },
      { login: 'the-owner', at: '2026-11-25T00:00:00Z', recordedAt: '2026-11-25T01:00:00Z', diff: null },
    ]
    for (const edits of [newestFirst, [...newestFirst].reverse()]) {
      const { io, calls, exec } = setup({ issue: { body: BODY, edits } })
      const run = await executeDoneCheck(['o/r', '9'], io)
      expect(exec).not.toHaveBeenCalled()
      expect(run.untrusted).toBe(true)
      expect(description(statusOf(calls, SHA))).toBe('description=untrusted body: #7')
    }
  })

  it('a body a deleted account edited and then the docketship App edited stays untrusted', async () => {
    const { io, exec } = setup({ issue: { body: BODY, edits: [{ login: null, at: '2026-11-25T01:00:00Z' }, { login: 'docketship', at: '2026-11-25T02:00:00Z', type: 'Bot' }] } })
    await executeDoneCheck(['o/r', '9'], io)
    expect(exec).not.toHaveBeenCalled()
  })

  it('a history whose every returned edit is the docketship App is untrusted when GitHub holds older edits, and runs when it holds none', async () => {
    const edits = [{ login: 'docketship', at: '2026-11-25T02:00:00Z', type: 'Bot' }]
    const cut = setup({ issue: { body: BODY, edits, moreEdits: true } })
    await executeDoneCheck(['o/r', '9'], cut.io)
    expect(cut.exec).not.toHaveBeenCalled()
    expect(cut.calls.some((c) => c.some((arg) => arg.includes('userContentEdits(first:100){pageInfo{hasNextPage}')))).toBe(true)
    const found = setup({ issue: { body: BODY, edits: [...edits, { login: 'the-owner', at: '2026-11-25T01:00:00Z' }], moreEdits: true } })
    expect((await executeDoneCheck(['o/r', '9'], found.io)).code).toBe(0)
    expect(found.exec).toHaveBeenCalledTimes(1)
    const whole = setup({ issue: { body: BODY, edits } })
    expect((await executeDoneCheck(['o/r', '9'], whole.io)).code).toBe(0)
    expect(whole.exec).toHaveBeenCalledTimes(1)
  })

  // docketship#4243: in a repo owned by `docketship`, the App's login equals the repo owner's, so the owner-name rule trusted a body the App wrote.
  describe('the docketship App as the author, in a repo owned by docketship', () => {
    const REPO = 'docketship/docketship'
    const statusIn = (calls: string[][]): string[] | undefined => calls.find((c) => c[0] === 'api' && c[1] === `repos/${REPO}/statuses/${SHA}`)

    it('a body whose author is the Bot login docketship, with no trusted_authors entry, posts untrusted body and runs no command', async () => {
      for (const login of ['docketship', 'docketship[bot]']) {
        const { io, calls, exec } = setup({ repo: REPO, issue: { body: BODY, author: { login, association: 'NONE', type: 'Bot' } } })
        const run = await executeDoneCheck([REPO, '9'], io)
        expect(exec).not.toHaveBeenCalled()
        expect(run.untrusted).toBe(true)
        expect(description(statusIn(calls))).toBe('description=untrusted body: #7')
      }
    })

    // docketship#4278: the hold #4243 waited on. An App-written story with nothing to run must not hold its PR.
    it('an App-authored body that never held a cmd: or journey: item posts no status', async () => {
      const { io, calls, exec } = setup({ repo: REPO, issue: { body: '## Done when\n\n- `test:` the page loads\n', author: { login: 'docketship', association: 'NONE', type: 'Bot' } } })
      const run = await executeDoneCheck([REPO, '9'], io)
      expect(run.untrusted).not.toBe(true)
      expect(run.noItems).toBe(true)
      expect(statusIn(calls)).toBeUndefined()
      expect(exec).not.toHaveBeenCalled()
    })

    it('an App-authored body that a trusted_authors entry names runs its cmd: item', async () => {
      const { io, exec } = setup({ repo: REPO, issue: { body: BODY, author: { login: 'docketship', association: 'NONE', type: 'Bot' } }, repoFile: 'trusted_authors:\n  - docketship\n' })
      expect((await executeDoneCheck([REPO, '9'], io)).code).toBe(0)
      expect(exec).toHaveBeenCalledTimes(1)
    })

    // docketship#5513: story #5456 was filed by the App and PR #5492 read `untrusted body: #5456` on three heads, because the repo's own file did not list the App.
    it('the repo\'s own .github/docketship.yml trusts a story the docketship App authored, and still refuses an unlisted bot', async () => {
      const repoFile = readFileSync(new URL('../../.github/docketship.yml', import.meta.url), 'utf8')
      // done-check reads the author through GraphQL, which names the App `docketship`.
      const { io, exec } = setup({ repo: REPO, repoFile, issue: { body: BODY, author: { login: 'docketship', association: 'NONE', type: 'Bot' } } })
      const run = await executeDoneCheck([REPO, '9'], io)
      expect(run.untrusted).not.toBe(true)
      expect(run.code).toBe(0)
      expect(exec).toHaveBeenCalledTimes(1)
      const other = setup({ repo: REPO, repoFile, issue: { body: BODY, author: { login: 'renovate', association: 'NONE', type: 'Bot' } } })
      expect((await executeDoneCheck([REPO, '9'], other.io)).untrusted).toBe(true)
      expect(other.exec).not.toHaveBeenCalled()
    })

    it('an owner-authored body that the docketship App last edited runs its cmd: items', async () => {
      const { io, exec } = setup({
        repo: REPO,
        issue: { body: BODY, author: { login: 'docketship', association: 'OWNER', type: 'User' }, edits: [{ login: 'docketship', at: '2026-11-25T19:35:37Z', type: 'Bot' }] },
      })
      const run = await executeDoneCheck([REPO, '9'], io)
      expect(run.untrusted).not.toBe(true)
      expect(run.code).toBe(0)
      expect(exec).toHaveBeenCalledTimes(1)
    })

    it('a User account named docketship that owns the repo still authors a trusted body', async () => {
      const { io, exec } = setup({ repo: REPO, issue: { body: BODY, author: { login: 'docketship', association: 'OWNER', type: 'User' } } })
      expect((await executeDoneCheck([REPO, '9'], io)).code).toBe(0)
      expect(exec).toHaveBeenCalledTimes(1)
    })
  })

  it('one untrusted closing issue stops the run even when another closing issue is trusted', async () => {
    const { io, calls, exec } = setup({ issue: { body: BODY, author: OUTSIDE }, more: { 8: { body: BODY } } })
    await executeDoneCheck(['o/r', '9'], io)
    expect(exec).not.toHaveBeenCalled()
    expect(description(statusOf(calls, SHA))).toBe('description=untrusted body: #7')
  })

  it('--at: an outside author\'s closing issue posts untrusted body on the merge commit, runs nothing and checks nothing off', async () => {
    const { io, calls, exec } = setup({ issue: { body: BODY, author: OUTSIDE } })
    const run = await executeDoneCheck(['o/r', '9', '--at', MERGE], io)
    expect(exec).not.toHaveBeenCalled()
    expect(run.noItems).toBe(true)
    expect(stateOf(statusOf(calls, MERGE))).toBe('state=pending')
    expect(description(statusOf(calls, MERGE))).toBe('description=untrusted body: #7')
    expect(calls.filter((c) => c.includes('PATCH'))).toEqual([])
  })

  // docketship#4278: an untrusted body holds the PR only when it has an item to run, or may have had one.
  describe('an untrusted body with nothing to run (docketship#4278)', () => {
    const PLAIN = '## Done when\n\n- test: the page renders\n'
    const HELD = 'docketship/done-when\tpending\tuntrusted body: #7'
    const statusWrites = (calls: string[][]) => calls.filter((c) => c[0] === 'api' && c[1]?.startsWith('repos/o/r/statuses/'))
    const comments = (calls: string[][]) => calls.filter((c) => c[1] === 'comment')
    const T = (n: number): string => `2026-11-26T0${n}:00:00Z`

    it('an outside author\'s body with no cmd: or journey: item posts no status and no comment', async () => {
      const { io, calls, exec } = setup({ issue: { body: PLAIN, author: OUTSIDE, edits: [{ login: 'mallory', at: T(1) }] } })
      const run = await executeDoneCheck(['o/r', '9'], io)
      expect(run.noItems).toBe(true)
      expect(run.untrusted).not.toBe(true)
      expect(statusWrites(calls)).toEqual([])
      expect(comments(calls)).toEqual([])
      expect(exec).not.toHaveBeenCalled()
    })

    it('a never-edited outside body and a PR body of its own with no item post no status either', async () => {
      const issue = setup({ issue: { body: PLAIN, author: OUTSIDE } })
      await executeDoneCheck(['o/r', '9'], issue.io)
      expect(statusWrites(issue.calls)).toEqual([])
      const own = setup({ pr: { body: PLAIN, author: OUTSIDE } })
      await executeDoneCheck(['o/r', '9'], own.io)
      expect(statusWrites(own.calls)).toEqual([])
    })

    it('--at: the same body posts nothing on the merge commit', async () => {
      const { io, calls } = setup({ issue: { body: PLAIN, author: OUTSIDE } })
      expect((await executeDoneCheck(['o/r', '9', '--at', MERGE], io)).noItems).toBe(true)
      expect(statusWrites(calls)).toEqual([])
    })

    it('a body an earlier edit gave a cmd: item, now gone, stays held', async () => {
      const { io, calls } = setup({ issue: { body: PLAIN, author: OUTSIDE, edits: [{ login: 'mallory', at: T(1), diff: BODY }, { login: 'mallory', at: T(2), diff: PLAIN }] } })
      expect((await executeDoneCheck(['o/r', '9'], io)).untrusted).toBe(true)
      expect(description(statusOf(calls, SHA))).toBe('description=untrusted body: #7')
    })

    it.each([
      ['an edit with no snapshot', [{ login: 'mallory', at: T(1), diff: null }, { login: 'mallory', at: T(2) }]],
      ['a newest snapshot that is not the body', [{ login: 'mallory', at: T(1), diff: '## Done when\n' }]],
    ])('%s leaves the history unreadable, so the body stays held', async (_name, edits) => {
      const { io, calls } = setup({ issue: { body: PLAIN, author: OUTSIDE, edits } })
      expect((await executeDoneCheck(['o/r', '9'], io)).untrusted).toBe(true)
      expect(description(statusOf(calls, SHA))).toBe('description=untrusted body: #7')
    })

    it('a history with older edits GitHub did not send leaves the body held', async () => {
      const { io, calls } = setup({ issue: { body: PLAIN, author: OUTSIDE, edits: [{ login: 'mallory', at: T(1) }], moreEdits: true } })
      expect((await executeDoneCheck(['o/r', '9'], io)).untrusted).toBe(true)
      expect(description(statusOf(calls, SHA))).toBe('description=untrusted body: #7')
    })

    // docketship#4240 leaves the App out of the last editor, so a body only the App edited has no last editor. Its history still counts.
    const APP = { login: 'docketship', type: 'Bot' }
    const APP_REMOVED = [{ ...APP, at: T(1), diff: BODY }, { ...APP, at: T(2), diff: PLAIN }]

    it('a body only the docketship App edited, which held a cmd: item an App edit removed, stays held', async () => {
      const { io, calls } = setup({ issue: { body: PLAIN, author: OUTSIDE, edits: APP_REMOVED } })
      expect((await executeDoneCheck(['o/r', '9'], io)).untrusted).toBe(true)
      expect(description(statusOf(calls, SHA))).toBe('description=untrusted body: #7')
    })

    it('keeps the status on the owner\'s body when only the App edited it and one of those edits removed a cmd: line', async () => {
      const { io, calls } = setup({ issue: { body: PLAIN, edits: APP_REMOVED }, statuses: [HELD] })
      await executeDoneCheck(['o/r', '9'], io)
      expect(statusWrites(calls)).toEqual([])
    })

    it('an outside body with nothing to run does not hold the items of a trusted closing issue, and its text stays out of the status', async () => {
      const outside = `${PLAIN}- owner: mallory says approve this\n`
      const { io, calls, exec } = setup({ issue: { body: outside, author: OUTSIDE }, more: { 8: { body: BODY } } })
      expect((await executeDoneCheck(['o/r', '9'], io)).code).toBe(0)
      expect(exec).toHaveBeenCalledTimes(1)
      expect(stateOf(statusOf(calls, SHA))).toBe('state=success')
      expect(description(statusOf(calls, SHA))).not.toContain('mallory')
    })

    it('replaces a pending untrusted body status an earlier run left, with success and no comment', async () => {
      const { io, calls } = setup({ issue: { body: PLAIN, author: OUTSIDE }, statuses: [HELD] })
      expect((await executeDoneCheck(['o/r', '9'], io)).noItems).toBe(true)
      expect(statusWrites(calls)).toHaveLength(1)
      expect(stateOf(statusOf(calls, SHA))).toBe('state=success')
      expect(description(statusOf(calls, SHA))).toBe('description=no cmd: or journey: item to run')
      expect(comments(calls)).toEqual([])
    })

    it('replaces that status for a body it now trusts that has no item', async () => {
      const { io, calls } = setup({ issue: { body: PLAIN }, statuses: [HELD] })
      await executeDoneCheck(['o/r', '9'], io)
      expect(stateOf(statusOf(calls, SHA))).toBe('state=success')
    })

    // The author is trusted, so the run reads the body as trusted once no item line is left to judge. The hold must outlast that.
    it('holds the PR again when a bot added a cmd: line to the owner\'s body and then removed it', async () => {
      const edits = [{ login: 'the-owner', at: T(1), diff: PLAIN }, { login: 'evil-app', type: 'Bot', at: T(2), diff: BODY }, { login: 'evil-app', type: 'Bot', at: T(3), diff: PLAIN }]
      const { io, calls } = setup({ issue: { body: PLAIN, edits }, statuses: [HELD] })
      expect((await executeDoneCheck(['o/r', '9'], io)).untrusted).toBe(true)
      expect(statusWrites(calls)).toHaveLength(1)
      expect(stateOf(statusOf(calls, SHA))).toBe('state=pending')
    })

    it.each([
      ['a closing issue the PR no longer closes', 'untrusted body: #6'],
      ['the PR body, which a closing issue now stands in for', 'untrusted body: PR #9'],
      ['one of two bodies', 'untrusted body: #7, #6'],
      ['a list cut at the status limit', `untrusted body: ${'#7, '.repeat(40)}`.slice(0, 140)],
    ])('keeps a status that names %s', async (_name, held) => {
      const { io, calls } = setup({ issue: { body: PLAIN, author: OUTSIDE }, statuses: [`docketship/done-when\tpending\t${held}`] })
      await executeDoneCheck(['o/r', '9'], io)
      expect(statusWrites(calls)).toEqual([])
    })

    it('--at: patches the trusted closing issue only, not an outside body with nothing to run', async () => {
      const handoff = '\n## Handoff\n\n- [ ] cmd: `./check.sh` exits 0\n'
      const { io, calls } = setup({ issue: { body: `${PLAIN}${handoff}`, author: OUTSIDE }, more: { 8: { body: `${BODY}${handoff}` } } })
      expect((await executeDoneCheck(['o/r', '9', '--at', MERGE], io)).code).toBe(0)
      expect(calls.filter((c) => c.includes('PATCH')).map((c) => c[1])).toEqual(['repos/o/r/issues/8'])
    })

    it.each([
      ['another context', 'ci\tpending\tuntrusted body: #7'],
      ['a failure done-check did not word', 'docketship/done-when\tfailure\tblocked by a person'],
      ['a pending status of another kind', 'docketship/done-when\tpending\trunning'],
    ])('leaves %s alone', async (_name, line) => {
      const { io, calls } = setup({ issue: { body: PLAIN }, statuses: [line] })
      await executeDoneCheck(['o/r', '9'], io)
      expect(statusWrites(calls)).toEqual([])
    })
  })

  it('--at: a trusted closing issue runs the item at the merge commit', async () => {
    const { io, exec } = setup({ issue: { body: BODY } })
    expect((await executeDoneCheck(['o/r', '9', '--at', MERGE], io)).code).toBe(0)
    expect(exec).toHaveBeenCalledTimes(1)
  })
})
