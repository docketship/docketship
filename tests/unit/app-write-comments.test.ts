// docketship#5370: `done-check`, `brief post`, `run post`, and the story budget's park write their GitHub comments with the repo's App
// installation token, so a comment shows `docketship[bot]` and not the signed-in person. Each test runs a writer against a fake `gh` and a fake hub token lookup.
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStoryBudget, issueParker } from '../../src/budget/story-budget.js'
import { briefMain } from '../../src/cli/commands/brief-cli.js'
import { ownerName } from '../../src/core/owner.js'
import { realDoneCheckIo, executeDoneCheck, type DoneCheckIo } from '../../src/done-check/done-check.js'
import { tokenWriteGh } from '../../src/github-app/app-write-gh.js'
import { type GhRunOptions, type Ports, type RunResult } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import { runMain } from '../../src/cli/commands/run-cli.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'
import { NO_INSTALLATION } from '../../packages/hub/src/github.js'
import { sourceReply } from '../helpers/done-check-source.js'
import { FakeIssuesGithub } from '../helpers/fake-issues-gh.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { testPorts } from '../helpers/test-ports.js'
import { tmpDir } from '../helpers/tmp.js'

const HUB = 'https://hub.example.test:8975'
const APP_TOKEN = 'ghs_app_installation'
const NO_ENV_FILE = '/nonexistent/docketship-env'
const HUB_KEYS = ['DOCKETSHIP_HUB_URL', 'DOCKETSHIP_HUB_TOKEN', 'DOCKETSHIP_API_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']
const minted = (): Response => Response.json({ token: APP_TOKEN, expiresAt: '2026-12-04T20:00:00Z' })
const unavailable = (message: string) => (): Response => Response.json({ name: 'Unavailable', message, code: 503 }, { status: 503 })

interface Call {
  args: string[]
  /** The `GH_TOKEN` the call's child environment carried; null means the child inherits the stored login. */
  token: string | null
}

interface World {
  github: FakeIssuesGithub
  calls: Call[]
  tokenRequests: string[]
  /** The calls that write: a comment, a body edit, a label. */
  writes(): Call[]
  stderr(): string
}

let previous: Ports | undefined
let errors: string[] = []
beforeEach(() => {
  errors = []
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => (errors.push(String(text)), true))
})
afterEach(() => {
  if (previous !== undefined) installPorts(previous)
  previous = undefined
  vi.restoreAllMocks()
})

const isWrite = (args: string[]): boolean => args[1] === 'comment' || args.includes('-f') || args.includes('PATCH') || args.includes('POST') || args.includes('DELETE')

/** Installs a fake `gh` holding o/r#5 and a hub whose `:token` answers `lookup`. `hub: false` is a machine that names no hub. */
function world({ lookup = minted, hub = true, run }: { lookup?: () => Response; hub?: boolean; run?: (args: readonly string[], opts?: GhRunOptions) => string } = {}): World {
  const github = new FakeIssuesGithub()
  github.add({ repo: 'o/r', number: 5, state: 'open', stateReason: null, body: '## Done when\n- x\n' })
  const calls: Call[] = []
  const tokenRequests: string[] = []
  const base = testPorts()
  const clean = Object.fromEntries(Object.entries(base.env.all()).filter(([key]) => !HUB_KEYS.includes(key)))
  const env = { ...clean, ...(hub ? { DOCKETSHIP_HUB_URL: HUB, DOCKETSHIP_API_TOKEN: 'api-token' } : {}) }
  const answer = (args: readonly string[], opts?: GhRunOptions): string => run?.(args, opts) ?? github.gh.runSync(args, opts).stdout
  previous = installPorts({
    ...base,
    github: {
      ...github.gh,
      run: async (args, opts): Promise<RunResult> => {
        calls.push({ args: [...args], token: opts?.env?.GH_TOKEN ?? null })
        return { stdout: answer(args, opts), stderr: '' }
      },
      runSync: (args, opts): RunResult => {
        calls.push({ args: [...args], token: opts?.env?.GH_TOKEN ?? null })
        return { stdout: answer(args, opts), stderr: '' }
      },
    },
    env: {
      ...base.env,
      all: () => env,
      fetch: async (input) => {
        const url = String(input)
        if (!url.endsWith(':token')) return Response.json({})
        tokenRequests.push(url)
        return lookup()
      },
    },
  })
  return { github, calls, tokenRequests, writes: () => calls.filter((c) => isWrite(c.args)), stderr: () => errors.join('') }
}

const tokens = (w: World): Array<string | null> => w.writes().map((c) => c.token)

describe('docketship brief post writes as the App', () => {
  const BLOCK = `## For ${ownerName()}\n\n- What: Adds migration 0042.\n- Why ${ownerName()}: infra/** is held.\n- Evidence: CI green on 6bb6a3f9; 412 passed, 0 failed.\n- Recommendation: Merge. No backfill.\n- Options: - Merge (Recommended): the thread merges it. - Start review: a thread re-checks it. - Close PR: the PR is dropped.\n`
  const file = (block = BLOCK): string => {
    const f = path.join(tmpDir('brief-app-'), 'brief.md')
    fs.writeFileSync(f, block)
    return f
  }
  const post = (block = BLOCK): Promise<number> => briefMain(['post', 'o/r', '5', '--file', file(block)], NO_ENV_FILE)

  it('posts the brief comment with the App token', async () => {
    const w = world()
    expect(await post()).toBe(0)
    expect(w.tokenRequests).toEqual([`${HUB}/api/repos/o/r:token`])
    expect(w.writes().map((c) => c.args.includes('POST'))).toEqual([true])
    expect(tokens(w)).toEqual([APP_TOKEN])
  })

  it('edits an earlier brief comment with the App token', async () => {
    const w = world()
    await post()
    expect(await post(BLOCK.replace('412 passed', '413 passed'))).toBe(0)
    expect(w.writes().filter((c) => c.args.includes('PATCH')).map((c) => c.token)).toEqual([APP_TOKEN])
  })

  it('writes with the stored login when no App installation covers the repo', async () => {
    const w = world({ lookup: unavailable(NO_INSTALLATION) })
    expect(await post()).toBe(0)
    expect(tokens(w)).toEqual([null])
  })

  it('writes nothing and quotes the error when the lookup fails any other way', async () => {
    const w = world({ lookup: unavailable('The GitHub App token request failed; the hub log names the cause') })
    expect(await post()).toBe(1)
    expect(w.writes()).toEqual([])
    expect(w.stderr()).toContain('The GitHub App token request failed')
  })

  it('asks for no token on a usage error', async () => {
    const w = world()
    expect(await briefMain(['post', 'o/r', '5'], NO_ENV_FILE)).toBe(2)
    expect(w.tokenRequests).toEqual([])
  })
})

describe('docketship run post writes as the App', () => {
  const STEP = { when: { kind: 'after-merge', pr: 3260, base: 'develop' }, where: { repo: 'acme/widgets', dir: 'infra' }, command: 'pulumi up --stack prod', changes: 'the prod stack' }
  const file = (): string => {
    const f = path.join(tmpDir('run-app-'), 'run.json')
    fs.writeFileSync(f, JSON.stringify(STEP))
    return f
  }

  it('posts the Run step comment with the App token', async () => {
    const w = world()
    expect(await runMain(['post', 'o/r', '5', '--file', file()], NO_ENV_FILE)).toBe(0)
    expect(w.tokenRequests).toEqual([`${HUB}/api/repos/o/r:token`])
    expect(w.writes().map((c) => c.args.includes('POST'))).toEqual([true])
    expect(tokens(w)).toEqual([APP_TOKEN])
  })

  it('writes nothing when the lookup fails', async () => {
    const w = world({ lookup: unavailable('The GitHub App token request failed; the hub log names the cause') })
    expect(await runMain(['post', 'o/r', '5', '--file', file()], NO_ENV_FILE)).toBe(1)
    expect(w.writes()).toEqual([])
  })

  it('asks for no token on a usage error', async () => {
    const w = world()
    expect(await runMain(['post', 'o/r', '5'], NO_ENV_FILE)).toBe(2)
    expect(w.tokenRequests).toEqual([])
  })
})

describe('the story budget park writes as the App', () => {
  const NOW = new Date('2026-12-04T00:00:00.000Z')

  /** The hub's park: `issueParker` over `tokenWriteGh`, which takes the broker's installation token in process. */
  async function park(tokenFor: (repo: string) => Promise<string | null>): Promise<Call[]> {
    const github = new FakeIssuesGithub()
    github.add({ repo: 'o/r', number: 7, state: 'open', stateReason: null, body: 'Story body.\n\n## Done when\n\n- test: it works.\n' })
    const calls: Call[] = []
    const recording = {
      run: async (args: readonly string[], opts?: GhRunOptions) => {
        calls.push({ args: [...args], token: opts?.env?.GH_TOKEN ?? null })
        return github.gh.run(args, opts)
      },
    }
    const writer = tokenWriteGh(recording, tokenFor, {})
    const budget = createStoryBudget({
      store: createMemoryStateStore(),
      limits: { launches: 1, turns: 50, hours: 72 },
      now: () => NOW,
      ...issueParker(writer, () => NOW, () => undefined),
      holder: 'hub-a',
      warn: () => undefined,
    })
    await budget.recordLaunch('story:o/r#7', 't1')
    await budget.check('story:o/r#7', 'launch')
    return calls.filter((c) => isWrite(c.args))
  }

  it('writes the question, the comment and the label with the broker token', async () => {
    const written = await park(async () => APP_TOKEN)
    expect(written.map((c) => c.args.find((a) => a.startsWith('repos/')))).toEqual(['repos/o/r/issues/7', 'repos/o/r/issues/7/comments', 'repos/o/r/issues/7/labels'])
    expect(written.map((c) => c.token)).toEqual([APP_TOKEN, APP_TOKEN, APP_TOKEN])
  })

  it('writes on the login for a repo the App does not cover', async () => {
    expect((await park(async () => null)).map((c) => c.token)).toEqual([null, null, null])
  })

  it('drops a login token variable from the child environment', async () => {
    const seen: Array<NodeJS.ProcessEnv | undefined> = []
    const writer = tokenWriteGh({ run: async (_args, opts) => (seen.push(opts?.env), { stdout: '', stderr: '' }) }, async () => APP_TOKEN, { GITHUB_TOKEN: 'login', GH_TOKEN: 'login', HOME: '/h' })
    await writer.run(['api', 'x'], { repo: 'o/r' })
    expect(seen[0]).toEqual({ HOME: '/h', GH_TOKEN: APP_TOKEN })
  })
})

describe('done-check writes its comments as the App', () => {
  const SHA = 'a'.repeat(39) + '1'
  const doneWhen = '## Done when\n\n- `cmd:` `true`\n\n## Won\'t\n\n- nothing\n'

  it('posts the PR comment through commentGh and the status through gh', async () => {
    const dir = tmpDir('done-check-app-')
    const read: string[][] = []
    const wrote: string[][] = []
    const io: DoneCheckIo = {
      gh: fakeGitHub({ run: (args) => {
        read.push([...args])
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ headRefOid: SHA, body: 'Closes #7', closingIssuesReferences: [{ number: 7 }] })
        return sourceReply(args, { 7: doneWhen }) ?? ''
      } }),
      commentGh: async () => ({ run: async (args) => (wrote.push([...args]), { stdout: '', stderr: '' }) }),
      checkout: async () => ({ dir, cleanup: async () => {} }),
      exec: async () => ({ code: 0, output: '' }),
      nodeBinDir: () => '/usr/bin',
      pathExists: fs.existsSync,
      out: () => undefined,
      err: () => undefined,
    }
    await executeDoneCheck(['o/r', '9'], io)
    expect(wrote.map((a) => a.slice(0, 3))).toEqual([['pr', 'comment', '9']])
    expect(read.filter((a) => a[1] === 'comment')).toEqual([])
    expect(read.some((a) => a[0] === 'api' && a[1] === `repos/o/r/statuses/${SHA}`)).toBe(true)
  })

  it('writes no comment, and still posts the status, when the App lookup answers null', async () => {
    const dir = tmpDir('done-check-app-')
    const read: string[][] = []
    const err: string[] = []
    const io: DoneCheckIo = {
      gh: fakeGitHub({ run: (args) => {
        read.push([...args])
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ headRefOid: SHA, body: 'Closes #7', closingIssuesReferences: [{ number: 7 }] })
        return sourceReply(args, { 7: doneWhen }) ?? ''
      } }),
      commentGh: async () => null,
      checkout: async () => ({ dir, cleanup: async () => {} }),
      exec: async () => ({ code: 0, output: '' }),
      nodeBinDir: () => '/usr/bin',
      pathExists: fs.existsSync,
      out: () => undefined,
      err: (text) => void err.push(text),
    }
    await executeDoneCheck(['o/r', '9'], io)
    expect(read.filter((a) => a[1] === 'comment')).toEqual([])
    expect(read.some((a) => a[0] === 'api' && a[1] === `repos/o/r/statuses/${SHA}`)).toBe(true)
    expect(err.join('')).toContain('no App token for o/r')
  })

  it('the real io writes a comment with the App token, looked up once per repo', async () => {
    const w = world()
    const io = realDoneCheckIo('/nonexistent/repo')
    const first = await io.commentGh!('o/r')
    const second = await io.commentGh!('o/r')
    await first!.run(['pr', 'comment', '9', '--repo', 'o/r', '--body', 'x'])
    await second!.run(['issue', 'comment', '7', '--repo', 'o/r', '--body', 'y'])
    expect(w.tokenRequests).toHaveLength(1)
    expect(tokens(w)).toEqual([APP_TOKEN, APP_TOKEN])
  })

  it('the real io writes with the stored login when no App installation covers the repo', async () => {
    const w = world({ lookup: unavailable(NO_INSTALLATION) })
    const writer = await realDoneCheckIo('/nonexistent/repo').commentGh!('o/r')
    await writer!.run(['pr', 'comment', '9', '--repo', 'o/r', '--body', 'x'])
    expect(tokens(w)).toEqual([null])
  })

  it('the real io answers null and writes nothing when the lookup fails any other way', async () => {
    const w = world({ lookup: unavailable('The GitHub App token request failed; the hub log names the cause') })
    expect(await realDoneCheckIo('/nonexistent/repo').commentGh!('o/r')).toBeNull()
    expect(w.writes()).toEqual([])
    expect(w.stderr()).toContain('The GitHub App token request failed')
  })
})
