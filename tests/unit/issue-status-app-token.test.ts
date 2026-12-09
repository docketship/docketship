// docketship#5134: `issue-status` and `epic-verify` write with the repo's App installation token, so the comments show `docketship[bot]` and not the person.
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { epicVerifyMain } from '../../src/cli/commands/epic-verify-cli.js'
import { issueStatusMain } from '../../src/cli/commands/issue-status-cli.js'
import { NO_INSTALLATION } from '../../packages/hub/src/github.js'
import { type Ports } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import { FakeIssuesGithub } from '../helpers/fake-issues-gh.js'
import { testPorts } from '../helpers/test-ports.js'
import { tmpDir } from '../helpers/tmp.js'

const HUB = 'https://hub.example.test:8975'
const APP_TOKEN = 'ghs_app_installation'
const NO_ENV_FILE = '/nonexistent/docketship-env'
const HUB_KEYS = ['DOCKETSHIP_HUB_URL', 'DOCKETSHIP_HUB_TOKEN', 'DOCKETSHIP_API_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'T3CODE_THREAD_ID']

const minted = (): Response => Response.json({ token: APP_TOKEN, expiresAt: '2026-12-02T20:00:00Z' })
const unavailable = (message: string) => (): Response => Response.json({ name: 'Unavailable', message, code: 503 }, { status: 503 })

interface World {
  github: FakeIssuesGithub
  /** Every `gh` call with the token its child environment carried; null means the child inherits the stored login. */
  calls: Array<{ args: string[]; token: string | null }>
  tokenRequests: string[]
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

/** Installs a fake `gh` holding issue o/r#5, and a hub whose `:token` answers `lookup`. `hub: false` is a machine that names no hub. `thread` is the T3CODE_THREAD_ID the thread's environment carries; none by default. */
function world({ lookup = minted, hub = true, thread }: { lookup?: () => Response; hub?: boolean; thread?: string } = {}): World {
  const github = new FakeIssuesGithub()
  github.add({ repo: 'o/r', number: 5, state: 'open', stateReason: null, body: '## Done when\n- x\n' })
  const calls: World['calls'] = []
  const tokenRequests: string[] = []
  const base = testPorts()
  const clean = Object.fromEntries(Object.entries(base.env.all()).filter(([key]) => !HUB_KEYS.includes(key)))
  const env = { ...clean, ...(hub ? { DOCKETSHIP_HUB_URL: HUB, DOCKETSHIP_API_TOKEN: 'api-token' } : {}), ...(thread === undefined ? {} : { T3CODE_THREAD_ID: thread }) }
  previous = installPorts({
    ...base,
    github: {
      ...github.gh,
      runSync: (args, opts) => {
        calls.push({ args: [...args], token: opts?.env?.GH_TOKEN ?? null })
        return github.gh.runSync(args, opts)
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
  return { github, calls, tokenRequests, stderr: () => errors.join('') }
}

const isWrite = (args: string[]): boolean => args[0] === 'issue' || args.includes('-f') || args.includes('PATCH') || args.includes('DELETE')
const writes = (w: World): World['calls'] => w.calls.filter((call) => isWrite(call.args))
const kindOf = (args: string[]): string => (args[0] === 'issue' ? `${args[0]} ${args[1]}` : args.includes('DELETE') ? 'delete' : args.includes('PATCH') ? 'patch' : 'post')
const kindsAndTokens = (w: World): Array<[string, string | null]> => writes(w).map((call) => [kindOf(call.args), call.token])

const STATUS = '<!-- docketship:status {"status":"ready"} -->\nStory status: ready.'
const seed = (w: World, bodies: string[]): void => void (w.github.find('o/r', 5).comments = bodies.map((body, at) => ({ id: at + 1, body })))

const run = (argv: string[]): Promise<number> => issueStatusMain(argv, NO_ENV_FILE)

describe('docketship issue-status writes as the App', () => {
  it('posts the first status comment with the repo App installation token, looked up on the hub', async () => {
    const w = world()
    expect(await run(['o/r', '5', 'active'])).toBe(0)
    expect(w.tokenRequests).toEqual([`${HUB}/api/repos/o/r:token`])
    expect(kindsAndTokens(w)).toEqual([['post', APP_TOKEN]])
  })

  it('edits the status comment body with the App token', async () => {
    const w = world()
    seed(w, [STATUS])
    expect(await run(['o/r', '5', 'active'])).toBe(0)
    expect(kindsAndTokens(w)).toEqual([['patch', APP_TOKEN]])
  })

  it('reposts an old status comment, posting and deleting with the App token', async () => {
    const w = world()
    seed(w, [STATUS, ...Array.from({ length: 10 }, (_, at) => `reply ${at}`)])
    expect(await run(['o/r', '5', 'active'])).toBe(0)
    expect(kindsAndTokens(w)).toEqual([['post', APP_TOKEN], ['delete', APP_TOKEN]])
  })

  it('comments and closes for done --done-by with the App token', async () => {
    const w = world()
    expect(await run(['--done-by', '#31', 'o/r', '5', 'done'])).toBe(0)
    expect(kindsAndTokens(w)).toEqual([['issue comment', APP_TOKEN], ['issue close', APP_TOKEN], ['post', APP_TOKEN]])
  })

  it('writes with the stored login when no App installation covers the repo', async () => {
    const w = world({ lookup: unavailable(NO_INSTALLATION) })
    expect(await run(['o/r', '5', 'active'])).toBe(0)
    expect(w.tokenRequests).toHaveLength(1)
    expect(kindsAndTokens(w)).toEqual([['post', null]])
  })

  it('writes nothing and quotes the error when the lookup fails any other way', async () => {
    const w = world({ lookup: unavailable('The GitHub App token request failed; the hub log names the cause') })
    expect(await run(['--done-by', '#31', 'o/r', '5', 'done'])).toBe(1)
    expect(writes(w)).toEqual([])
    expect(w.stderr()).toContain('The GitHub App token request failed')
  })

  it('writes with the stored login on a machine that names no hub', async () => {
    const w = world({ hub: false })
    expect(await run(['o/r', '5', 'active'])).toBe(0)
    expect(w.tokenRequests).toEqual([])
    expect(kindsAndTokens(w)).toEqual([['post', null]])
  })

  it('asks for no token for --dry-run or a usage error', async () => {
    const w = world()
    expect(await run(['--dry-run', 'o/r', '5', 'active'])).toBe(0)
    expect(await run(['o/r', '5', 'deferred'])).toBe(2)
    expect(w.tokenRequests).toEqual([])
    expect(writes(w)).toEqual([])
  })
})

describe('docketship epic-verify writes as the App', () => {
  const evidence = (): string => {
    const file = path.join(tmpDir('epic-verify-app-'), 'evidence.md')
    fs.writeFileSync(file, '- [x] a: PR #1\n')
    return file
  }

  it('posts the evidence, closes the epic and writes the status with the App token', async () => {
    const w = world()
    expect(await epicVerifyMain(['o/r', '5', '--evidence', evidence()], NO_ENV_FILE)).toBe(0)
    expect(kindsAndTokens(w)).toEqual([['issue comment', APP_TOKEN], ['issue close', APP_TOKEN], ['post', APP_TOKEN]])
  })

  it('writes nothing when the lookup fails', async () => {
    const w = world({ lookup: unavailable('The GitHub App token request failed; the hub log names the cause') })
    expect(await epicVerifyMain(['o/r', '5', '--evidence', evidence()], NO_ENV_FILE)).toBe(1)
    expect(writes(w)).toEqual([])
  })

  it('asks for no token when the evidence file cannot be read', async () => {
    const w = world()
    expect(await epicVerifyMain(['o/r', '5', '--evidence', '/nonexistent/evidence.md'], NO_ENV_FILE)).toBe(1)
    expect(w.tokenRequests).toEqual([])
  })
})

// docketship#5384: T3 sets T3CODE_THREAD_ID in a thread's environment, so an `active` marker can name the thread that wrote it and the hub can tell its own launch from a hand-started thread.
const statusJson = (w: World): string => (w.github.find('o/r', 5).comments ?? []).map((c) => c.body.split('\n')[0] ?? '').join('\n')

describe('docketship issue-status active names the thread that wrote it', () => {
  it('writes a marker naming T3CODE_THREAD_ID for an active status', async () => {
    const w = world({ thread: 'thr-x' })
    expect(await run(['o/r', '5', 'active'])).toBe(0)
    expect(statusJson(w)).toBe('<!-- docketship:status {"status":"active","thread":"thr-x"} -->')
  })

  it('writes no thread when the environment carries none', async () => {
    const w = world()
    expect(await run(['o/r', '5', 'active'])).toBe(0)
    expect(statusJson(w)).toBe('<!-- docketship:status {"status":"active"} -->')
  })

  it('writes no thread on a status other than active', async () => {
    const w = world({ thread: 'thr-x' })
    expect(await run(['o/r', '5', 'blocked', 'waits'])).toBe(0)
    expect(statusJson(w)).not.toContain('thr-x')
  })
})
