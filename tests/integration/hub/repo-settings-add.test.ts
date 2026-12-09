// The Settings Repos card adds repos: `GET /api/repo-settings/offered` lists the GitHub repos the registry lacks, and `POST /api/repo-settings:add` writes them to the registry and switches each on.
// It leaves `autostart:repos` alone, which Setup's Go owns. The registry writer and the GitHub list are fakes; no test touches `gh`, Redis or T3.
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createRowWrites } from '../../../packages/hub/src/row-writes.ts'
import { readSharedPrefs } from '../../../packages/hub/src/settings-services.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { parseDisabledRepos } from '../../../src/state/prefs-store.js'
import type { StateStore } from '../../../src/state/state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const NOW = new Date('2026-12-04T12:00:00.000Z')
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  base: string
  shared: StateStore
  /** The registry's repos as the fake writer holds them. */
  registry: string[]
  /** Each list `addToRegistry` was asked to add. */
  added: string[][]
  /** Each repo `setRepoEnabled` was asked to switch on, in order. */
  switched: string[]
}

interface RigOptions {
  githubRepos?: () => Promise<{ repos: string[]; problem: string | null }>
  noRegistryWriter?: boolean
  noStore?: boolean
  addFails?: boolean
  /** A repo (lowercase) whose switch throws. */
  failSwitch?: string
  /** The registry writer reads, yields, then writes, as a writer with an await between its read and write does. */
  racyRegistry?: boolean
}

async function rig(options: RigOptions = {}): Promise<Rig> {
  const shared = createMemoryStateStore()
  const registry = ['acme/app']
  const added: string[][] = []
  const switched: string[] = []
  const github = createHubGithub({ store: createMemoryStateStore(), repos: () => registry })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  let disabled: string[] = []
  const guarded = (inner: ReturnType<typeof createRowWrites>): ReturnType<typeof createRowWrites> => ({
    ...inner,
    setRepoEnabled: async (repo: string, enabled: boolean) => {
      if (repo.toLowerCase() === options.failSwitch) throw new Error('store is down')
      switched.push(repo)
      return inner.setRepoEnabled(repo, enabled)
    },
  })
  const settle = async (): Promise<void> => { disabled = parseDisabledRepos((await readSharedPrefs(shared))['repos:disabled']) }
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    stateStore: shared,
    github,
    link,
    allowCommands: true,
    rows: { now: () => NOW, projects: () => [], ...(options.noStore === true ? {} : { writes: guarded(createRowWrites({ store: shared, now: () => NOW, warn: () => undefined, host: 'hub-test' })) }), disabledRepos: () => disabled, settle },
    settings: {
      readPrefs: () => readSharedPrefs(shared),
      host: 'venus',
      githubRepos: options.githubRepos ?? (async () => ({ repos: ['acme/app', 'Acme/Lib', 'acme/tool'], problem: null })),
      ...(options.noRegistryWriter === true ? {} : {
        addToRegistry: async (repos: string[]) => {
          if (options.addFails === true) throw new Error('registry is read-only')
          if (options.racyRegistry === true) {
            const snapshot = registry.slice()
            await new Promise((resolve) => setTimeout(resolve, 20))
            registry.splice(0, registry.length, ...snapshot, ...repos)
          } else registry.push(...repos)
          added.push(repos)
        },
      }),
    },
  })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  return { base, shared, registry, added, switched }
}

interface RepoSetting { repo: string; enabled: boolean }
const offered = async (r: Rig): Promise<{ status: number; body: { offered: string[]; problem: string | null } }> => {
  const res = await fetch(`${r.base}/api/repo-settings/offered`, { headers: auth })
  return { status: res.status, body: (await res.json()) as { offered: string[]; problem: string | null } }
}
const add = (r: Rig, body: unknown): Promise<Response> => fetch(`${r.base}/api/repo-settings:add`, { method: 'POST', headers: auth, body: JSON.stringify(body) })
const prefs = async (r: Rig): Promise<Record<string, string>> => Object.fromEntries(Object.entries(await r.shared.getAllRecords('prefs')).map(([key, record]) => [key, (record as { value: string }).value]))

describe('GET /api/repo-settings/offered', () => {
  it('lists the GitHub repos the registry lacks, matching the registry in any case', async () => {
    const r = await rig()
    expect(await offered(r)).toEqual({ status: 200, body: { offered: ['Acme/Lib', 'acme/tool'], problem: null } })
  })

  it('answers no repos and gh\'s text when the GitHub list fails', async () => {
    const r = await rig({ githubRepos: async () => ({ repos: [], problem: 'gh repo list failed on the hub machine: not signed in' }) })
    expect(await offered(r)).toEqual({ status: 200, body: { offered: [], problem: 'gh repo list failed on the hub machine: not signed in' } })
  })

  it('answers no repos and the error text when the GitHub list throws', async () => {
    const r = await rig({ githubRepos: async () => { throw new Error('gh is missing') } })
    const { body } = await offered(r)
    expect(body.offered).toEqual([])
    expect(body.problem).toContain('gh is missing')
  })

  it('answers 404 for any other record id', async () => {
    const r = await rig()
    expect((await fetch(`${r.base}/api/repo-settings/nope`, { headers: auth })).status).toBe(404)
  })
})

describe('POST /api/repo-settings:add', () => {
  it('adds each repo to the registry, switches it on, answers the list, and leaves autostart:repos alone', async () => {
    const r = await rig()
    const res = await add(r, { repos: ['acme/lib', 'acme/tool'] })
    expect(res.status).toBe(200)
    expect(r.added).toEqual([['Acme/Lib', 'acme/tool']])
    expect(((await res.json()) as RepoSetting[]).map((s) => [s.repo, s.enabled])).toEqual([['acme/app', true], ['Acme/Lib', true], ['acme/tool', true]])
    const held = await prefs(r)
    expect(held['autostart:repos']).toBeUndefined()
    expect(parseDisabledRepos(held['repos:disabled'])).toEqual([])
    expect((await offered(r)).body.offered).toEqual([])
  })

  it('switches a repo on that an earlier switch turned off, without adding it to the registry twice', async () => {
    const r = await rig()
    await fetch(`${r.base}/api/repo-settings:switch`, { method: 'POST', headers: auth, body: JSON.stringify({ repo: 'acme/app', enabled: false }) })
    expect(parseDisabledRepos((await prefs(r))['repos:disabled'])).toEqual(['acme/app'])
    const res = await add(r, { repos: ['acme/app'] })
    expect(res.status).toBe(200)
    expect(r.added).toEqual([])
    expect(parseDisabledRepos((await prefs(r))['repos:disabled'])).toEqual([])
  })

  it('answers 400 for a repo neither the registry nor GitHub names, and writes nothing', async () => {
    const r = await rig()
    const res = await add(r, { repos: ['acme/lib', 'acme/nope'] })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { message: string }).message).toContain('acme/nope')
    expect(r.added).toEqual([])
    expect(await prefs(r)).toEqual({})
  })

  it('switches on every repo it can when one switch throws, then answers 503 naming the one that failed', async () => {
    const r = await rig({ failSwitch: 'acme/tool' })
    const res = await add(r, { repos: ['acme/lib', 'acme/tool', 'acme/app'] })
    expect(res.status).toBe(503)
    expect(((await res.json()) as { message: string }).message).toContain('acme/tool')
    expect(r.switched).toEqual(['Acme/Lib', 'acme/app'])
    expect(r.registry).toEqual(['acme/app', 'Acme/Lib', 'acme/tool'])
  })

  it('keeps both repos when two adds run at once against a registry writer that yields between read and write', async () => {
    const r = await rig({ racyRegistry: true })
    const [a, b] = await Promise.all([add(r, { repos: ['acme/lib'] }), add(r, { repos: ['acme/tool'] })])
    expect([a.status, b.status]).toEqual([200, 200])
    expect([...r.registry].sort()).toEqual(['Acme/Lib', 'acme/app', 'acme/tool'])
  })

  it('answers 400 to a body with no repos', async () => {
    const r = await rig()
    expect((await add(r, {})).status).toBe(400)
    expect((await add(r, { repos: [] })).status).toBe(400)
  })

  it('answers 501 when the hub cannot write its registry, and writes nothing', async () => {
    const r = await rig({ noRegistryWriter: true })
    expect((await add(r, { repos: ['acme/lib'] })).status).toBe(501)
    expect(await prefs(r)).toEqual({})
  })

  it('answers 501 when the hub has no shared store', async () => {
    const r = await rig({ noStore: true })
    expect((await add(r, { repos: ['acme/lib'] })).status).toBe(501)
    expect(r.added).toEqual([])
  })

  it('answers 503 when the registry write throws, and switches nothing', async () => {
    const r = await rig({ addFails: true })
    const res = await add(r, { repos: ['acme/lib'] })
    expect(res.status).toBe(503)
    expect(((await res.json()) as { message: string }).message).toContain('registry is read-only')
    expect(await prefs(r)).toEqual({})
  })
})
