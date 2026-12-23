// docketship#2347: the hub's `setup` service gives the setup page what its steps show (the GitHub check, the machines, the defaults, the model table prefilled from T3's providers, the repos) and its Go verb
// (the chosen repos are written to `autostart:repos`, an enabled switch each, and the completion time to `setup:completed-at`). The `story-budget` service holds the story budget limits in `settings:story-budget`.
// A write lands in the shared `prefs` set, so each test reads it back from the same memory store. No test touches Redis, `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createRowWrites } from '../../../packages/hub/src/row-writes.ts'
import { readSharedPrefs } from '../../../packages/hub/src/settings-services.ts'
import { githubReposOf } from '../../../packages/hub/src/serve-live.ts'
import { DEFAULT_TABLE } from '../../../src/model-select/table.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.js'
import type { AutomationRecord } from '../../../src/core/model.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const NOW = new Date('2026-11-07T12:00:00.000Z')
const HOST = 'alpha'
const CODEX = { instanceId: 'codex', label: 'Codex', models: [{ model: 'gpt-x', label: 'GPT X', reasoning: { optionId: 'effort', levels: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }], defaultLevel: 'medium' } }] }
const SETTINGS = { modelSelection: { instanceId: 'codex', model: 'gpt-x' }, runtimeMode: 'auto' as const, interactionMode: 'default' as const }
const PROJECTS = [
  { dir: '/work/app', repo: 'Acme/App' },
  { dir: '/work/lib', repo: 'acme/lib' },
]

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  base: string
  shared: StateStore
  /** Each repo list `addToRegistry` was asked to add, in call order. */
  added: string[][]
  /** What `records` held at the moment `addToRegistry` ran, to show Go adds before it writes. */
  heldWhenAdded: Array<Record<string, string>>
}

interface RigOptions {
  allowCommands?: boolean
  github?: () => Promise<{ login: string | null; problem: string | null }>
  providers?: Array<typeof CODEX>
  machines?: string[]
  /** The registry's repos. Default: `PROJECTS`. */
  registry?: Array<{ dir: string; repo: string }>
  /** What `gh repo list` answers. Absent: the hub has no GitHub repo list to ask. */
  githubRepos?: () => Promise<{ repos: string[]; problem: string | null }>
  /** False: the hub cannot write the registry. */
  canAddToRegistry?: boolean
  addFails?: boolean
  /** docketship#5110: the `modelSelect` block of `config.json`. */
  modelSelect?: { table: Record<string, Record<string, { instanceId: string; model: string }>> }
  /** docketship#5156: whether the hub holds a usable GitHub App key. Absent: the settings omit it. */
  githubApp?: boolean
  /** docketship#5197: whether `config.json` marks this machine hub-only. Absent: the settings omit it. */
  hubOnly?: boolean
  /** docketship#5278: a connected agent serving `machine` commands. It answers each op with this function's reply and records the op. */
  agent?: { calls: Array<{ op: string; body?: unknown }>; reply: (op: string, body: unknown) => Record<string, unknown> }
  /** docketship#303: the daily status review's hooks. `syncs` counts each re-arm a save asked for; `records` are the `status-review` records the service lists. */
  statusReview?: { syncs: string[]; records: AutomationRecord[] }
}

async function rig(options: RigOptions = {}): Promise<Rig> {
  const shared = createMemoryStateStore()
  const state = createMemoryStateStore()
  const registry = [...(options.registry ?? PROJECTS)]
  const added: string[][] = []
  const heldWhenAdded: Array<Record<string, string>> = []
  const github = createHubGithub({ store: state, repos: ['acme/app', 'acme/lib'] })
  const baseLink = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const agent = options.agent
  const machineLink = options.machines === undefined ? baseLink : { ...baseLink, connected: () => options.machines ?? [], t3EnvironmentIds: () => Object.fromEntries((options.machines ?? []).map((id) => [id, `env-${id}`])) }
  const link = agent === undefined ? machineLink : {
    ...machineLink,
    connected: () => [HOST],
    serves: (_id: string, op: string) => op === 'machine',
    machineOn: async (_id: string, payload: { op: string; body?: unknown }) => {
      agent.calls.push(payload)
      return { machine: agent.reply(payload.op, payload.body) } as never
    },
  }
  const writes = options.allowCommands === false ? undefined : createRowWrites({ store: shared, now: () => NOW, warn: () => undefined, host: 'hub-test' })
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    github,
    link,
    allowCommands: options.allowCommands !== false,
    ...(options.statusReview === undefined ? {} : { statusReview: { sync: async () => void options.statusReview?.syncs.push('sync'), records: () => options.statusReview?.records ?? [] } }),
    rows: { now: () => NOW, projects: () => registry, machineLabel: (id) => id.toUpperCase(), ...(writes === undefined ? {} : { writes }) },
    settings: {
      readPrefs: () => readSharedPrefs(shared),
      host: HOST,
      ...(options.modelSelect === undefined ? {} : { modelSelect: () => options.modelSelect as never }),
      ...(options.github === undefined ? {} : { github: options.github }),
      ...(options.githubApp === undefined ? {} : { githubApp: options.githubApp }),
      ...(options.hubOnly === undefined ? {} : { hubOnly: options.hubOnly }),
      ...(options.githubRepos === undefined ? {} : { githubRepos: options.githubRepos }),
      ...(options.canAddToRegistry === false ? {} : {
        addToRegistry: async (repos: string[]) => {
          heldWhenAdded.push(await records({ shared, base: '', added, heldWhenAdded }))
          if (options.addFails === true) throw new Error('EACCES: registry is read only')
          added.push(repos)
          registry.push(...repos.map((repo) => ({ dir: `/work/${repo}`, repo })))
        },
      }),
    },
    launch: { defaultMachine: HOST, config: { default: SETTINGS, projects: {}, providers: options.providers ?? [CODEX] } },
  })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  return { base, shared, added, heldWhenAdded }
}

const get = (r: Rig, path: string): Promise<Response> => fetch(`${r.base}${path}`, { headers: auth })
const post = (r: Rig, path: string, body: unknown = {}): Promise<Response> => fetch(`${r.base}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body) })
const records = async (r: Rig): Promise<Record<string, string>> => Object.fromEntries(Object.entries(await r.shared.getAllRecords('prefs')).map(([key, record]) => [key, (record as { value: string }).value]))

describe('GET /api/setup-page', () => {
  it('answers the signed-in GitHub login', async () => {
    const r = await rig({ github: async () => ({ login: 'octo', problem: null }) })
    const body = (await (await get(r, '/api/setup-page')).json()) as { github: unknown }
    expect(body.github).toEqual({ ok: true, login: 'octo', problem: null })
  })

  it('answers the problem a failed GitHub check names', async () => {
    const r = await rig({ github: async () => ({ login: null, problem: 'gh is not signed in on this machine; run gh auth login' }) })
    const body = (await (await get(r, '/api/setup-page')).json()) as { github: unknown }
    expect(body.github).toEqual({ ok: false, login: null, problem: 'gh is not signed in on this machine; run gh auth login' })
  })

  it('answers a failed GitHub check with the thrown text when the check throws', async () => {
    const r = await rig({ github: async () => { throw new Error('spawn gh ENOENT') } })
    const body = (await (await get(r, '/api/setup-page')).json()) as { github: { ok: boolean; problem: string } }
    expect(body.github.ok).toBe(false)
    expect(body.github.problem).toContain('spawn gh ENOENT')
  })

  it('answers no GitHub check when the hub has no gh login to ask', async () => {
    const r = await rig()
    const body = (await (await get(r, '/api/setup-page')).json()) as { github: unknown }
    expect(body.github).toEqual({ ok: false, login: null, problem: 'This hub has no gh login to check GitHub with' })
  })

  // docketship#5156: the Polling card reads NO APP and names the gh login once the hub reports no App.
  it('answers githubApp false when the hub has no usable App key, or names none, and true when it has one', async () => {
    const appOf = async (options: RigOptions): Promise<unknown> => ((await (await get(await rig(options), '/api/setup-page')).json()) as { githubApp: unknown }).githubApp
    expect(await appOf({ githubApp: false })).toBe(false)
    expect(await appOf({})).toBe(false)
    expect(await appOf({ githubApp: true })).toBe(true)
  })

  // docketship#5197: section 2 of /v2/setup draws state D (HUB ONLY · NO AGENT) from this field.
  it('answers hubOnly true when the hub machine runs no agent, and false when it does or names none', async () => {
    const hubOnlyOf = async (options: RigOptions): Promise<unknown> => ((await (await get(await rig(options), '/api/setup-page')).json()) as { hubOnly: unknown }).hubOnly
    expect(await hubOnlyOf({ hubOnly: true })).toBe(true)
    expect(await hubOnlyOf({ hubOnly: false })).toBe(false)
    expect(await hubOnlyOf({})).toBe(false)
  })

  it('lists the machines that report, labelled, connected first', async () => {
    const r = await rig({ machines: ['alpha', 'beta'] })
    const body = (await (await get(r, '/api/setup-page')).json()) as { machines: unknown }
    expect(body.machines).toEqual([
      { id: 'alpha', label: 'ALPHA', connected: true },
      { id: 'beta', label: 'BETA', connected: true },
    ])
  })

  it('answers the defaults a limit resets to', async () => {
    const r = await rig()
    const body = (await (await get(r, '/api/setup-page')).json()) as { defaults: unknown }
    expect(body.defaults).toEqual({ machineMaxThreads: 4, machineAutostartsPerHour: 20, storyBudget: { launches: 8, turns: 50, hours: 72 } })
  })

  it('shows the config\'s table cell next to the cells a saved override names (#5110)', async () => {
    const cell = { instanceId: 'claude', model: 'haiku' }
    const r = await rig({ providers: [], modelSelect: { table: { menial: { claude: cell } } } })
    await r.shared.putRecords('prefs', { 'settings:model-select': { value: JSON.stringify({ table: { deep: { claude: { instanceId: 'claude', model: 'opus' } } } }) } })
    const body = (await (await get(r, '/api/setup-page')).json()) as { models: { table: Record<string, Record<string, unknown>> } }
    expect(body.models.table.menial?.claude).toEqual(cell)
    expect(body.models.table.deep?.claude).toEqual({ instanceId: 'claude', model: 'opus' })
  })

  it('prefills every model cell from the provider T3 reports, and names each cell it replaced', async () => {
    const r = await rig()
    const body = (await (await get(r, '/api/setup-page')).json()) as { models: { table: Record<string, Record<string, unknown>>; changed: string[]; providers: number } }
    for (const row of ['menial', 'daily-coding', 'daily-general', 'deep']) for (const lane of ['claude', 'openrouter']) expect(body.models.table[row]?.[lane]).toEqual({ instanceId: 'codex', model: 'gpt-x', options: [{ id: 'effort', value: 'medium' }] })
    expect(body.models.changed).toHaveLength(8)
    expect(body.models.providers).toBe(1)
  })

  it('keeps the default table when T3 reports no providers', async () => {
    const r = await rig({ providers: [] })
    const body = (await (await get(r, '/api/setup-page')).json()) as { models: { table: unknown; changed: string[]; providers: number } }
    expect(body.models.table).toEqual(DEFAULT_TABLE)
    expect(body.models.changed).toEqual([])
    expect(body.models.providers).toBe(0)
  })

  it('lists the registry repos with none watched before Go', async () => {
    const r = await rig()
    const body = (await (await get(r, '/api/setup-page')).json()) as { repos: unknown; completedAt: unknown }
    expect(body.repos).toEqual([{ repo: 'Acme/App', watching: false, inRegistry: true }, { repo: 'acme/lib', watching: false, inRegistry: true }])
    expect(body.completedAt).toBeNull()
  })

  it('adds the signed-in user\'s GitHub repos the registry does not list, marked as not in the registry', async () => {
    const r = await rig({ githubRepos: async () => ({ repos: ['acme/app', 'octo/new-thing', 'Octo/Other'], problem: null }) })
    const body = (await (await get(r, '/api/setup-page')).json()) as { repos: unknown; reposProblem: unknown }
    expect(body.repos).toEqual([
      { repo: 'Acme/App', watching: false, inRegistry: true },
      { repo: 'acme/lib', watching: false, inRegistry: true },
      { repo: 'octo/new-thing', watching: false, inRegistry: false },
      { repo: 'Octo/Other', watching: false, inRegistry: false },
    ])
    expect(body.reposProblem).toBeNull()
  })

  it('offers the GitHub repos of an empty registry', async () => {
    const r = await rig({ registry: [], githubRepos: async () => ({ repos: ['octo/new-thing'], problem: null }) })
    const body = (await (await get(r, '/api/setup-page')).json()) as { repos: unknown }
    expect(body.repos).toEqual([{ repo: 'octo/new-thing', watching: false, inRegistry: false }])
  })

  it('keeps the registry repos and names the problem when gh repo list fails', async () => {
    const r = await rig({ githubRepos: async () => ({ repos: [], problem: 'gh repo list failed: rate limited' }) })
    const body = (await (await get(r, '/api/setup-page')).json()) as { repos: unknown[]; reposProblem: unknown }
    expect(body.repos).toHaveLength(2)
    expect(body.reposProblem).toBe('gh repo list failed: rate limited')
  })

  it('answers the thrown text when the GitHub repo list throws', async () => {
    const r = await rig({ githubRepos: async () => { throw new Error('spawn gh ENOENT') } })
    const body = (await (await get(r, '/api/setup-page')).json()) as { repos: unknown[]; reposProblem: string }
    expect(body.repos).toHaveLength(2)
    expect(body.reposProblem).toContain('spawn gh ENOENT')
  })
})

// docketship#5278: /v2/setup's Track button runs the machine's `apply-repos` (POST /api/setup:apply-repos) and then the hub's `go` (POST /api/setup-page:go) with the same repos.
describe('/v2/setup Track: apply-repos then setup-page:go', () => {
  const track = async (r: Rig, repos: string[]): Promise<void> => {
    expect((await post(r, '/api/setup:apply-repos', { repos })).status).toBe(200)
    expect((await post(r, '/api/setup-page:go', { repos })).status).toBe(200)
  }

  it('names the tracked repos in autostart:repos and sets setup:completed-at', async () => {
    const calls: Array<{ op: string; body?: unknown }> = []
    const r = await rig({ agent: { calls, reply: () => ({ added: ['acme/app'] }) } })
    expect(await records(r)).toEqual({})
    await track(r, ['acme/app'])
    expect(calls).toEqual([{ op: 'setup-repos', body: { repos: ['acme/app'] } }])
    const held = await records(r)
    expect(JSON.parse(held['autostart:repos'] ?? 'null')).toEqual(['acme/app'])
    expect(held['setup:completed-at']).toBe(NOW.toISOString())
  })

  it('answers GET /api/walkthrough with offer: true afterwards, and offer: false before', async () => {
    const r = await rig({ agent: { calls: [], reply: () => ({ added: ['acme/lib'] }) } })
    const offer = async (): Promise<boolean> => ((await (await get(r, '/api/walkthrough')).json()) as { offer: boolean }).offer
    expect(await offer()).toBe(false)
    await track(r, ['acme/lib'])
    expect(await offer()).toBe(true)
  })

  it('writes neither pref when only apply-repos ran (the page before docketship#5278)', async () => {
    const r = await rig({ agent: { calls: [], reply: () => ({ added: ['acme/app'] }) } })
    expect((await post(r, '/api/setup:apply-repos', { repos: ['acme/app'] })).status).toBe(200)
    expect(await records(r)).toEqual({})
  })
})

describe('POST /api/setup-page:go', () => {
  it('watches the chosen repos, switches them on and records when setup finished', async () => {
    const r = await rig()
    await post(r, '/api/repo-settings:switch', { repo: 'acme/app', enabled: false })
    expect(JSON.parse((await records(r))['repos:disabled'] ?? '[]')).toEqual(['acme/app'])
    const res = await post(r, '/api/setup-page:go', { repos: ['acme/app'] })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, watching: ['acme/app'], completedAt: NOW.toISOString() })
    const held = await records(r)
    expect(JSON.parse(held['autostart:repos'] ?? 'null')).toEqual(['acme/app'])
    expect(JSON.parse(held['repos:disabled'] ?? '[]')).toEqual([])
    expect(held['setup:completed-at']).toBe(NOW.toISOString())
    const after = (await (await get(r, '/api/setup-page')).json()) as { repos: unknown; completedAt: unknown }
    expect(after.repos).toEqual([{ repo: 'Acme/App', watching: true, inRegistry: true }, { repo: 'acme/lib', watching: false, inRegistry: true }])
    expect(after.completedAt).toBe(NOW.toISOString())
    expect(r.added).toEqual([])
  })

  it('adds a chosen GitHub repo the registry lacks before it writes autostart:repos', async () => {
    const r = await rig({ githubRepos: async () => ({ repos: ['octo/new-thing'], problem: null }) })
    const res = await post(r, '/api/setup-page:go', { repos: ['acme/app', 'Octo/New-Thing'] })
    expect(res.status).toBe(200)
    expect(r.added).toEqual([['octo/new-thing']])
    expect(r.heldWhenAdded).toEqual([{}])
    expect(JSON.parse((await records(r))['autostart:repos'] ?? 'null')).toEqual(['acme/app', 'octo/new-thing'])
    const after = (await (await get(r, '/api/setup-page')).json()) as { repos: Array<{ repo: string; watching: boolean; inRegistry: boolean }> }
    expect(after.repos.find((repo) => repo.repo === 'octo/new-thing')).toEqual({ repo: 'octo/new-thing', watching: true, inRegistry: true })
  })

  // docketship#2601: a user whose repos sit in a GitHub organisation sees them on the page and Go adds one. `githubReposOf` runs for real over a fake `gh`.
  it('lists an organisation\'s repo the user does not own and Go adds it to the registry and ends with it watched', async () => {
    const answers: Record<string, string> = {
      'repo list --limit 200 --no-archived --json nameWithOwner --jq .[].nameWithOwner': 'octo/mine\n',
      'api user/orgs --paginate --jq .[].login': 'acme\n',
      'repo list acme --limit 200 --no-archived --json nameWithOwner --jq .[].nameWithOwner': 'acme/app\nacme/org-only\n',
    }
    const fakeGh = { run: async (args: readonly string[]) => ({ stdout: answers[args.join(' ')] ?? '', stderr: '' }) } as Parameters<typeof githubReposOf>[0]
    const r = await rig({ githubRepos: githubReposOf(fakeGh) })
    const before = (await (await get(r, '/api/setup-page')).json()) as { repos: unknown; reposProblem: unknown }
    expect(before.repos).toEqual([
      { repo: 'Acme/App', watching: false, inRegistry: true },
      { repo: 'acme/lib', watching: false, inRegistry: true },
      { repo: 'octo/mine', watching: false, inRegistry: false },
      { repo: 'acme/org-only', watching: false, inRegistry: false },
    ])
    expect(before.reposProblem).toBeNull()
    const res = await post(r, '/api/setup-page:go', { repos: ['acme/org-only'] })
    expect(res.status).toBe(200)
    expect(r.added).toEqual([['acme/org-only']])
    expect(JSON.parse((await records(r))['autostart:repos'] ?? 'null')).toEqual(['acme/org-only'])
    const after = (await (await get(r, '/api/setup-page')).json()) as { repos: Array<{ repo: string; watching: boolean; inRegistry: boolean }> }
    expect(after.repos.find((repo) => repo.repo === 'acme/org-only')).toEqual({ repo: 'acme/org-only', watching: true, inRegistry: true })
  })

  it('ends Go with the one chosen repo watched when the registry starts empty', async () => {
    const r = await rig({ registry: [], githubRepos: async () => ({ repos: ['octo/new-thing', 'octo/other'], problem: null }) })
    const res = await post(r, '/api/setup-page:go', { repos: ['octo/new-thing'] })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, watching: ['octo/new-thing'], completedAt: NOW.toISOString() })
    const held = await records(r)
    expect(JSON.parse(held['autostart:repos'] ?? 'null')).toEqual(['octo/new-thing'])
    expect(held['setup:completed-at']).toBe(NOW.toISOString())
    const after = (await (await get(r, '/api/setup-page')).json()) as { repos: unknown }
    expect(after.repos).toEqual([{ repo: 'octo/new-thing', watching: true, inRegistry: true }, { repo: 'octo/other', watching: false, inRegistry: false }])
  })

  it('writes nothing when the registry add fails', async () => {
    const r = await rig({ addFails: true, githubRepos: async () => ({ repos: ['octo/new-thing'], problem: null }) })
    const res = await post(r, '/api/setup-page:go', { repos: ['octo/new-thing'] })
    expect(res.status).toBe(503)
    expect(JSON.stringify(await res.json())).toContain('registry')
    expect(await records(r)).toEqual({})
  })

  it('refuses a repo missing from both the registry and the GitHub list, and adds nothing', async () => {
    const r = await rig({ githubRepos: async () => ({ repos: ['octo/new-thing'], problem: null }) })
    const res = await post(r, '/api/setup-page:go', { repos: ['octo/new-thing', 'nobody/nothing'] })
    expect(res.status).toBe(400)
    expect(JSON.stringify(await res.json())).toContain('nobody/nothing')
    expect(r.added).toEqual([])
    expect(await records(r)).toEqual({})
  })

  it('refuses a GitHub-only repo when the hub cannot write the registry', async () => {
    const r = await rig({ canAddToRegistry: false, githubRepos: async () => ({ repos: ['octo/new-thing'], problem: null }) })
    const res = await post(r, '/api/setup-page:go', { repos: ['octo/new-thing'] })
    expect(res.status).toBe(501)
    expect(await records(r)).toEqual({})
  })

  it('refuses a repo the registry does not list and writes nothing', async () => {
    const r = await rig()
    const res = await post(r, '/api/setup-page:go', { repos: ['acme/app', 'nobody/nothing'] })
    expect(res.status).toBe(400)
    expect(JSON.stringify(await res.json())).toContain('nobody/nothing')
    expect(await records(r)).toEqual({})
  })

  it('refuses an empty repo list', async () => {
    const r = await rig()
    expect((await post(r, '/api/setup-page:go', { repos: [] })).status).toBe(400)
  })

  it('is not served by a hub without command verbs', async () => {
    const r = await rig({ allowCommands: false })
    expect([403, 404, 405, 501]).toContain((await post(r, '/api/setup-page:go', { repos: ['acme/app'] })).status)
  })
})

describe('story-budget', () => {
  it('answers the defaults when nothing is saved', async () => {
    const r = await rig()
    const res = await get(r, '/api/story-budget')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ limits: { launches: 8, turns: 50, hours: 72 }, defaults: { launches: 8, turns: 50, hours: 72 }, overridden: false, problems: [] })
  })

  it('saves one limit into settings:story-budget and answers the others as the defaults', async () => {
    const r = await rig()
    const res = await post(r, '/api/story-budget:save', { turns: 20 })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ limits: { launches: 8, turns: 20, hours: 72 }, defaults: { launches: 8, turns: 50, hours: 72 }, overridden: true, problems: [] })
    expect(JSON.parse((await records(r))['settings:story-budget'] ?? 'null')).toEqual({ turns: 20 })
  })

  it('refuses a zero, a negative number and an unknown key', async () => {
    const r = await rig()
    expect((await post(r, '/api/story-budget:save', { turns: 0 })).status).toBe(400)
    expect((await post(r, '/api/story-budget:save', { hours: -1 })).status).toBe(400)
    expect((await post(r, '/api/story-budget:save', { minutes: 5 })).status).toBe(400)
    expect(await records(r)).toEqual({})
  })

  it('reset drops the saved limits', async () => {
    const r = await rig()
    await post(r, '/api/story-budget:save', { launches: 3 })
    expect(await (await post(r, '/api/story-budget:reset')).json()).toEqual({ ok: true })
    expect((await records(r))['settings:story-budget']).toBeUndefined()
    expect(((await (await get(r, '/api/story-budget')).json()) as { overridden: boolean }).overridden).toBe(false)
  })
})

describe('server-stop (docketship#350)', () => {
  const defaults = { minutes: 15, pinnedHours: null }

  it('answers 15 minutes, and never for a pinned thread, when nothing is saved', async () => {
    const r = await rig()
    const res = await get(r, '/api/server-stop')
    expect(res.status, await res.clone().text()).toBe(200)
    expect(await res.json()).toEqual({ ...defaults, defaults })
  })

  it('saves both limits into settings:server-stop, and a reload reads them', async () => {
    const r = await rig()
    const res = await post(r, '/api/server-stop:save', { minutes: 45, pinnedHours: 72 })
    expect(res.status, await res.clone().text()).toBe(200)
    expect(JSON.parse((await records(r))['settings:server-stop'] ?? 'null')).toEqual({ minutes: 45, pinnedHours: 72 })
    expect(await (await get(r, '/api/server-stop')).json()).toEqual({ minutes: 45, pinnedHours: 72, defaults })
  })

  it.each([{ minutes: 0, pinnedHours: null }, { minutes: 15, pinnedHours: 721 }, { minutes: 1.5, pinnedHours: null }, { minutes: 15 }, { minutes: 15, pinnedHours: null, extra: 1 }])('refuses %j and writes nothing', async (body) => {
    const r = await rig()
    expect((await post(r, '/api/server-stop:save', body)).status).toBe(400)
    expect(await records(r)).not.toHaveProperty('settings:server-stop')
  })
})

describe('status-review (docketship#303)', () => {
  it('answers the review off at 09:00 UTC when nothing is saved', async () => {
    const r = await rig()
    const res = await get(r, '/api/status-review')
    expect(res.status, await res.clone().text()).toBe(200)
    const off = { settleFinished: false, settleReplaced: false, restartReview: false }
    expect(await res.json()).toEqual({ enabled: false, time: '09:00', repairs: off, defaults: { enabled: false, time: '09:00', repairs: off }, reports: [] })
  })

  it('saves the setting into settings:status-review, re-arms the review, and a reload reads the saved values', async () => {
    const hooks = { syncs: [] as string[], records: [] as AutomationRecord[] }
    const r = await rig({ statusReview: hooks })
    const res = await post(r, '/api/status-review:save', { enabled: true, time: '07:45' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ enabled: true, time: '07:45', reports: [] })
    expect(JSON.parse((await records(r))['settings:status-review'] ?? 'null')).toEqual({ enabled: true, time: '07:45', repairs: { settleFinished: false, settleReplaced: false, restartReview: false } })
    expect(hooks.syncs).toEqual(['sync'])
    expect(await (await get(r, '/api/status-review')).json()).toMatchObject({ enabled: true, time: '07:45' })
  })

  it('saves each repair kind on its own switch, and a save that names no repairs keeps the ones stored', async () => {
    const r = await rig({ statusReview: { syncs: [] as string[], records: [] as AutomationRecord[] } })
    const saved = await post(r, '/api/status-review:save', { enabled: true, time: '07:45', repairs: { settleReplaced: true } })
    expect(saved.status, await saved.clone().text()).toBe(200)
    expect(await saved.json()).toMatchObject({ repairs: { settleFinished: false, settleReplaced: true, restartReview: false } })
    // A second save that sets one kind leaves the others as stored; a save with no repairs changes none.
    await post(r, '/api/status-review:save', { enabled: true, time: '07:45', repairs: { restartReview: true } })
    await post(r, '/api/status-review:save', { enabled: false, time: '08:00' })
    expect(JSON.parse((await records(r))['settings:status-review'] ?? 'null')).toEqual({ enabled: false, time: '08:00', repairs: { settleFinished: false, settleReplaced: true, restartReview: true } })
    expect(await (await get(r, '/api/status-review')).json()).toMatchObject({ enabled: false, repairs: { settleFinished: false, settleReplaced: true, restartReview: true } })
  })

  it('refuses a time that is not HH:MM, a missing switch, an unknown key and a repair that is not a boolean, and writes nothing', async () => {
    const r = await rig()
    for (const body of [{ enabled: true, time: '25:00' }, { enabled: true, time: '9:00' }, { time: '09:00' }, { enabled: true, time: '09:00', every: 2 }, { enabled: true, time: '09:00', repairs: { settleFinished: 'yes' } }, { enabled: true, time: '09:00', repairs: { mergePrs: true } }]) expect((await post(r, '/api/status-review:save', body)).status).toBe(400)
    expect(await records(r)).toEqual({})
  })

  it('lists the newest reports, newest first', async () => {
    const mk = (dueAt: string, value: object): AutomationRecord => ({ threadId: 'status-review', rule: 'status-review', key: dueAt, value: JSON.stringify(value), at: dueAt })
    const hooks = {
      syncs: [] as string[],
      records: [
        mk('2026-12-20T09:00:00.000Z', { kind: 'report', stalls: [] }),
        mk('2026-12-21T09:00:00.000Z', { kind: 'report', stalls: [{ kind: 'ready-no-thread', subject: 'story:acme/app#5', detail: 'acme/app#5 has been ready with no thread for 30 hours', clears: 'press Start on story:acme/app#5' }] }),
        mk('2026-12-19T09:00:00.000Z', { kind: 'skipped', error: 'gh: HTTP 502' }),
      ],
    }
    const r = await rig({ statusReview: hooks })
    const body = (await (await get(r, '/api/status-review')).json()) as { reports: Array<{ dueAt: string; kind: string }> }
    expect(body.reports.map((x) => [x.dueAt, x.kind])).toEqual([['2026-12-21T09:00:00.000Z', 'report'], ['2026-12-20T09:00:00.000Z', 'report'], ['2026-12-19T09:00:00.000Z', 'skipped']])
  })
})
