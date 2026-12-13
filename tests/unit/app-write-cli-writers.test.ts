// docketship#5371: `brief backfill`, `story file`, the onboard setup (`applyRepoSetup`) write to GitHub with the repo's App installation
// token, so an edit shows `docketship[bot]` and not the signed-in person. Each test runs a writer against a fake `gh` and a fake hub token lookup.
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { briefBackfillMain } from '../../src/cli/commands/brief-backfill-cli.js'
import { ownerName } from '../../src/core/owner.js'
import { buildOnboardContext } from '../../src/onboard/context.js'
import { applyRepoSetup } from '../../src/onboard/steps.js'
import { type GhRunOptions, type Ports, type RunResult } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import { storyFileMain } from '../../src/cli/commands/story-file-cli.js'
import { NO_INSTALLATION } from '../../packages/hub/src/github.js'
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
  calls: Call[]
  tokenRequests: string[]
  /** The calls that write: a comment edit, an issue create, a body edit, a label. */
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

const isWrite = (args: string[]): boolean => args.includes('-f') || args.includes('-F') || args.includes('PATCH') || args.includes('POST') || args.includes('DELETE') || (args[0] === 'issue' && args[1] === 'create') || (args[0] === 'label' && args[1] === 'create')

/** Installs a fake `gh` answering through `answer` and a hub whose `:token` answers `lookup` and whose `/api/rows` answers `rows`. */
function world({ lookup = minted, hub = true, rows = [], answer }: { lookup?: () => Response; hub?: boolean; rows?: unknown[]; answer: (args: readonly string[], opts?: GhRunOptions) => string }): World {
  const calls: Call[] = []
  const tokenRequests: string[] = []
  const base = testPorts()
  const clean = Object.fromEntries(Object.entries(base.env.all()).filter(([key]) => !HUB_KEYS.includes(key)))
  const env = { ...clean, ...(hub ? { DOCKETSHIP_HUB_URL: HUB, DOCKETSHIP_API_TOKEN: 'api-token' } : {}) }
  const take = (args: readonly string[], opts?: GhRunOptions): RunResult => {
    calls.push({ args: [...args], token: opts?.env?.GH_TOKEN ?? null })
    return { stdout: answer(args, opts), stderr: '' }
  }
  previous = installPorts({
    ...base,
    github: { ...base.github, run: async (args, opts) => take(args, opts), runSync: (args, opts) => take(args, opts) },
    env: {
      ...base.env,
      all: () => env,
      fetch: async (input) => {
        const url = String(input)
        if (url.endsWith(':token')) {
          tokenRequests.push(url)
          return lookup()
        }
        return url.includes('/api/rows') ? Response.json({ data: rows }) : Response.json({})
      },
    },
  })
  return { calls, tokenRequests, writes: () => calls.filter((c) => isWrite(c.args)), stderr: () => errors.join('') }
}

const tokens = (w: World): Array<string | null> => w.writes().map((c) => c.token)

const brief = (options: string): string => `<!-- docketship:brief {} -->\n## For ${ownerName()}\n\n- What: Should the PR merge now?\n- Why ${ownerName()}: held.\n- Evidence: CI green.\n- Recommendation: Merge. Green.\n- Options: ${options}`
const GOOD = brief('- Merge: lands it. - Wait: holds it.')

describe('docketship brief backfill writes as the App', () => {
  const row = { repo: 'o/r', key: 'story:o/r#1', presentation: { decision: { brief: { what: 'w' } } } }
  const comments = JSON.stringify({ id: 101, body: GOOD, user: 'u', userType: 'User', createdAt: null })
  const answer = (args: readonly string[]): string => (args.includes('--paginate') ? comments : '')

  it('edits the brief comment with the App token', async () => {
    const w = world({ rows: [row], answer })
    expect(await briefBackfillMain(['--apply'], NO_ENV_FILE)).toBe(0)
    expect(w.tokenRequests).toEqual([`${HUB}/api/repos/o/r:token`])
    expect(w.writes().map((c) => c.args.includes('PATCH'))).toEqual([true])
    expect(tokens(w)).toEqual([APP_TOKEN])
  })

  it('asks for no token and writes nothing without --apply', async () => {
    const w = world({ rows: [row], answer })
    expect(await briefBackfillMain([], NO_ENV_FILE)).toBe(0)
    expect(w.tokenRequests).toEqual([])
    expect(w.writes()).toEqual([])
  })

  it('writes with the stored login when no App installation covers the repo', async () => {
    const w = world({ rows: [row], answer, lookup: unavailable(NO_INSTALLATION) })
    expect(await briefBackfillMain(['--apply'], NO_ENV_FILE)).toBe(0)
    expect(tokens(w)).toEqual([null])
  })

  it('writes nothing and quotes the error when the lookup fails any other way', async () => {
    const w = world({ rows: [row], answer, lookup: unavailable('The GitHub App token request failed; the hub log names the cause') })
    expect(await briefBackfillMain(['--apply'], NO_ENV_FILE)).toBe(1)
    expect(w.writes()).toEqual([])
    expect(w.stderr()).toContain('The GitHub App token request failed')
  })
})

describe('docketship story file writes as the App', () => {
  const answer = (args: readonly string[]): string => {
    if (args[0] === 'issue' && args[1] === 'create') return 'https://github.com/o/r/issues/77\n'
    // #166: `story file` looks up the epic's sub-issues before it creates the story.
    if (args[0] === 'api' && args[1] === 'repos/o/r/issues/5/sub_issues?per_page=100') return '[]'
    if (args[0] === 'api' && /^repos\/o\/r\/issues\/\d+$/.test(args[1] ?? '') && args.length === 2) return JSON.stringify({ id: 9077, sub_issues_summary: { total: 1 } })
    return ''
  }
  const file = (): string => {
    const f = path.join(tmpDir('story-file-app-'), 'body.md')
    fs.writeFileSync(f, 'A story.\n\n## Done when\n\n- `test:` x\n')
    return f
  }
  const run = (): Promise<number> => storyFileMain(['o/r', '--parent', '5', '--title', 'a story', '--body-file', file()], NO_ENV_FILE)

  it('creates the issue, links it and writes its Related section with the App token', async () => {
    const w = world({ answer })
    expect(await run()).toBe(0)
    expect(w.tokenRequests).toEqual([`${HUB}/api/repos/o/r:token`])
    expect(w.writes().map((c) => c.args.slice(0, 2).join(' '))).toEqual(expect.arrayContaining(['issue create', 'api repos/o/r/issues/5/sub_issues', 'api repos/o/r/issues/77']))
    expect(new Set(tokens(w))).toEqual(new Set([APP_TOKEN]))
    expect(w.writes().length).toBeGreaterThanOrEqual(3)
  })

  it('writes with the stored login when no App installation covers the repo', async () => {
    const w = world({ answer, lookup: unavailable(NO_INSTALLATION) })
    expect(await run()).toBe(0)
    expect(new Set(tokens(w))).toEqual(new Set([null]))
  })

  it('creates nothing and quotes the error when the lookup fails any other way', async () => {
    const w = world({ answer, lookup: unavailable('The GitHub App token request failed; the hub log names the cause') })
    expect(await run()).toBe(1)
    expect(w.writes()).toEqual([])
    expect(w.stderr()).toContain('The GitHub App token request failed')
  })
})

describe('docketship onboard writes as the App', () => {
  const answer = (args: readonly string[]): string => (args[0] === 'api' && args.includes('POST') && args.includes('repos/o/r/issues') ? JSON.stringify({ html_url: 'https://github.com/o/r/issues/3' }) : '')
  const context = () => {
    const dir = tmpDir('onboard-app-')
    fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([{ name: 'r', tracker: 'github o/r' }]))
    return buildOnboardContext({ configPath: path.join(dir, 'config.json'), checkoutRoots: [] })
  }
  const rows = [{ repo: 'o/r', label: true, epic: { doneWhen: 'the first story ships' } }]

  it('creates the epic label and the starter epic with the App token', async () => {
    const w = world({ answer })
    const [result] = await applyRepoSetup(context(), rows)
    expect(result).toMatchObject({ repo: 'o/r', ok: true, labelCreated: true, epicUrl: 'https://github.com/o/r/issues/3' })
    expect(w.tokenRequests).toEqual([`${HUB}/api/repos/o/r:token`])
    expect(w.writes().map((c) => c.args[1])).toEqual(['repos/o/r/labels', 'repos/o/r/issues'])
    expect(tokens(w)).toEqual([APP_TOKEN, APP_TOKEN])
  })

  it('writes with the stored login when no App installation covers the repo', async () => {
    const w = world({ answer, lookup: unavailable(NO_INSTALLATION) })
    expect((await applyRepoSetup(context(), rows))[0]).toMatchObject({ ok: true })
    expect(tokens(w)).toEqual([null, null])
  })

  it('marks the repo failed and writes nothing when the lookup fails any other way', async () => {
    const w = world({ answer, lookup: unavailable('The GitHub App token request failed; the hub log names the cause') })
    const [result] = await applyRepoSetup(context(), rows)
    expect(result).toMatchObject({ repo: 'o/r', ok: false })
    expect(w.writes()).toEqual([])
    expect(w.stderr()).toContain('The GitHub App token request failed')
  })
})
