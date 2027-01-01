// docketship#2359: the hub serves the page's settings reads and the pref write: `prefs` (find and create), `providers`, `viewer`, `projects` and `updater`, each with the bridge's
// response body. A pref write lands in the shared `prefs` set under the record shape the bridges read, so each test reads it back through `createSharedPrefs` over the same memory store.
// No test touches Redis, `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createRowWrites } from '../../../packages/hub/src/row-writes.ts'
import { readSharedPrefs } from '../../../packages/hub/src/settings-services.ts'
import { createPickerMirrorSource } from '../../../src/github-mirror/adapters/picker-source.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createSharedPrefs } from '../../helpers/shared-prefs.js'
import type { StateStore } from '../../../src/state/state-store.js'
import { DEFAULT_THRESHOLD, tableFor } from '../../../src/model-select/table.js'
import { RUNTIME_MODES } from '../../../src/core/runtime-modes.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const REPO = 'acme/app'
const SELECTION = { instanceId: 'claude', model: 'opus' }
const SETTINGS = { modelSelection: SELECTION, runtimeMode: 'auto' as const, interactionMode: 'default' as const }
const PROVIDERS = [{ instanceId: 'claude', label: 'Claude', models: [{ model: 'opus', label: 'Opus' }] }]

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  base: string
  shared: StateStore
}

async function rig(options: { allowCommands?: boolean; withLaunch?: boolean; updaterProblem?: string | null; access?: boolean; anyAccount?: { instances(): string[]; pick(): Promise<string | undefined> } } = {}): Promise<Rig> {
  const shared = createMemoryStateStore()
  const state = createMemoryStateStore()
  const github = createHubGithub({ store: state, repos: [REPO] })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const writes = options.allowCommands === false ? undefined : createRowWrites({ store: shared, now: () => new Date('2026-11-07T12:00:00.000Z'), warn: () => undefined, host: 'hub-test' })
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    github,
    link,
    allowCommands: options.allowCommands !== false,
    rows: { now: () => new Date('2026-11-07T12:00:00.000Z'), projects: () => [{ dir: '/work/app', repo: REPO }], ...(writes === undefined ? {} : { writes }) },
    settings: {
      readPrefs: () => readSharedPrefs(shared),
      ...(options.access === false ? {} : { access: async () => ({ login: 'example-owner', role: 'maintainer' as const, readOnly: false }) }),
      updaterProblem: () => options.updaterProblem ?? null,
    },
    ...(options.withLaunch === false
      ? {}
      : { launch: { defaultMachine: 'venus', config: { default: SETTINGS, projects: { '/work/app': { ...SETTINGS, runtimeMode: 'full-access' as const } }, providers: PROVIDERS }, ...(options.anyAccount === undefined ? {} : { anyAccount: options.anyAccount }) } }),
  })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  const mirror = createPickerMirrorSource({ store: createStateStoreMirrorStore({ store: state }) })
  await mirror.save(REPO, {
    etag: null,
    graph: {
      repo: REPO,
      defaultBranch: 'develop',
      issues: [
        { number: 7, title: 'Hub serves settings', state: 'OPEN', stateReason: null, body: '## Done when\n- [ ] it works\n', url: `https://github.com/${REPO}/issues/7`, updatedAt: '2026-11-05T10:00:00Z', labels: ['story'], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [] },
      ],
    },
  })
  return { base, shared }
}

const get = (r: Rig, path: string): Promise<Response> => fetch(`${r.base}${path}`, { headers: auth })
const post = (r: Rig, path: string, body: unknown): Promise<Response> => fetch(`${r.base}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body) })

/** A bridge's view of the shared prefs: the same module a bridge runs. */
async function bridgePrefs(shared: StateStore) {
  const prefs = createSharedPrefs({ store: shared, file: { all: () => ({}) }, warn: () => undefined, waitMs: 20 })
  await prefs.start()
  cleanups.push(() => prefs.stop())
  return prefs
}

describe('GET /api/me/prefs', () => {
  it('answers the flat key to value map a bridge stored in the shared prefs set', async () => {
    const r = await rig()
    await r.shared.putRecords('prefs', { 'picker.runtimeMode': { value: 'auto' }, 'repos:disabled': { value: '["a/b"]' } })
    const res = await get(r, '/api/me/prefs')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ 'picker.runtimeMode': 'auto', 'repos:disabled': '["a/b"]' })
  })

  it('answers an empty map when the shared set holds none', async () => {
    const r = await rig()
    expect(await (await get(r, '/api/me/prefs')).json()).toEqual({})
  })

  it('answers 401 without the bearer token', async () => {
    const r = await rig()
    expect((await fetch(`${r.base}/api/me/prefs`)).status).toBe(401)
  })

  it('no longer serves the top-level /api/prefs path (#96)', async () => {
    const r = await rig()
    expect((await get(r, '/api/prefs')).status).toBe(404)
    expect((await post(r, '/api/prefs', { key: 'a', value: 'b' })).status).toBe(404)
  })
})

describe('POST /api/me/prefs', () => {
  it('writes the key into the shared prefs set, so a bridge reads the value and the change log names the key', async () => {
    const r = await rig()
    const prefs = await bridgePrefs(r.shared)
    const res = await post(r, '/api/me/prefs', { key: 'picker.modelSelection', value: '{"instanceId":"claude"}' })
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ key: 'picker.modelSelection', value: '{"instanceId":"claude"}' })
    expect(await r.shared.getRecords('prefs', ['picker.modelSelection'])).toEqual({ 'picker.modelSelection': { value: '{"instanceId":"claude"}' } })
    await expect.poll(() => prefs.all()['picker.modelSelection'], { timeout: 3000 }).toBe('{"instanceId":"claude"}')
    // The write is visible to the next read of the hub too.
    expect(await (await get(r, '/api/me/prefs')).json()).toEqual({ 'picker.modelSelection': '{"instanceId":"claude"}' })
  })

  it('writes a key that contains a colon, which a path id could not carry', async () => {
    const r = await rig()
    const res = await post(r, '/api/me/prefs', { key: 'startEnvironment:acme/app', value: 'local' })
    expect(res.status).toBe(201)
    expect(await r.shared.getRecords('prefs', ['startEnvironment:acme/app'])).toEqual({ 'startEnvironment:acme/app': { value: 'local' } })
  })

  it.each(['autostart:repos', 'settings:thread-limits'])('refuses %s with a 400 that names its own route, and stores nothing', async (key) => {
    const r = await rig()
    const res = await post(r, '/api/me/prefs', { key, value: '[]' })
    expect(res.status).toBe(400)
    expect(await r.shared.getAllRecords('prefs')).toEqual({})
  })

  it('answers 400 for a body with no value string', async () => {
    const r = await rig()
    expect((await post(r, '/api/me/prefs', { key: 'a' })).status).toBe(400)
    expect((await post(r, '/api/me/prefs', { value: 'a' })).status).toBe(400)
    expect((await post(r, '/api/me/prefs', { key: 'a', value: 3 })).status).toBe(400)
  })

  it('does not store the page cache key, as the bridge drops it', async () => {
    const r = await rig()
    const res = await post(r, '/api/me/prefs', { key: 'picker:cache', value: 'x'.repeat(100) })
    expect(res.status).toBe(201)
    expect(await r.shared.getAllRecords('prefs')).toEqual({})
  })

  it('answers 403 when the hub runs read-only, and stores nothing', async () => {
    const r = await rig({ allowCommands: false })
    const res = await post(r, '/api/me/prefs', { key: 'a', value: 'b' })
    expect(res.status).toBe(403)
    expect(await r.shared.getAllRecords('prefs')).toEqual({})
  })
})

describe('GET /api/me/viewer', () => {
  it('answers the signed-in login, role and read-only flag', async () => {
    const r = await rig()
    expect(await (await get(r, '/api/me/viewer')).json()).toEqual({ login: 'example-owner', role: 'maintainer', readOnly: false })
  })

  it('answers 501 when the hub resolves no viewer', async () => {
    const r = await rig({ access: false })
    expect((await get(r, '/api/me/viewer')).status).toBe(501)
  })

  it('no longer serves the top-level /api/viewer path (#96)', async () => {
    const r = await rig()
    expect((await get(r, '/api/viewer')).status).toBe(404)
  })
})

describe('GET /api/system/updater', () => {
  it('answers the problem text, or null when the hub is current', async () => {
    expect(await (await get(await rig(), '/api/system/updater')).json()).toEqual({ problem: null })
    expect(await (await get(await rig({ updaterProblem: 'behind develop by 3 commits' }), '/api/system/updater')).json()).toEqual({ problem: 'behind develop by 3 commits' })
  })

  // #4011: `updater` moved into the `system` group, so its former top-level path is gone.
  it('serves nothing at the former top-level path /api/updater', async () => {
    expect((await get(await rig(), '/api/updater')).status).toBe(404)
  })

  it('answers the system health read at the same group (the literal path does not shadow `get health`)', async () => {
    expect((await get(await rig(), '/api/system/health')).status).toBe(200)
  })
})

describe('GET /api/repos/projects', () => {
  it('answers 404 at the old top-level path', async () => {
    expect((await get(await rig(), '/api/projects')).status).toBe(404)
  })

  it('lists the registry project with the counts of its rows', async () => {
    const r = await rig()
    const body = (await (await get(r, '/api/repos/projects')).json()) as { projects: Array<{ project: string; label: string; ready: number; total: number }> }
    expect(body.projects).toEqual([{ project: '/work/app', label: 'app', ready: expect.any(Number), total: expect.any(Number) }])
    expect(body.projects[0]?.total).toBeGreaterThanOrEqual(1)
  })
})

describe('GET /api/limits/providers', () => {
  it('answers the bridge payload: the catalog, runtime modes, the project defaults, Auto, policy models and environments', async () => {
    const r = await rig()
    const body = await (await get(r, `/api/limits/providers?project=${encodeURIComponent('/work/app')}`)).json()
    expect(body).toEqual({
      providers: PROVIDERS,
      auto: { threshold: DEFAULT_THRESHOLD, table: tableFor(undefined) },
      runtimeModes: [...RUNTIME_MODES],
      defaults: { modelSelection: SELECTION, runtimeMode: 'full-access' },
      policyModels: {},
      environments: [{ id: 'local', label: 'venus' }],
    })
  })

  // docketship#2474: the bridge's `withAnyAccount` (src/app/launch.ts): the entry leads the catalog when a ready instance runs a claude-swap account, with the models every account instance lists.
  it('leads the catalog with Any Claude subscription when an instance runs a claude-swap account', async () => {
    const r = await rig({ anyAccount: { instances: () => ['claude'], pick: async () => 'claude' } })
    const body = (await (await get(r, '/api/limits/providers')).json()) as { providers: Array<{ instanceId: string; label: string; models: unknown[] }> }
    expect(body.providers.map((p) => p.instanceId)).toEqual(['any-account', 'claude'])
    expect(body.providers[0]).toMatchObject({ label: 'Any Claude subscription', models: PROVIDERS[0]!.models })
  })

  it('lists no any-account entry when no instance runs a claude-swap account', async () => {
    const r = await rig({ anyAccount: { instances: () => [], pick: async () => undefined } })
    const body = (await (await get(r, '/api/limits/providers')).json()) as { providers: Array<{ instanceId: string }> }
    expect(body.providers.map((p) => p.instanceId)).toEqual(['claude'])
  })

  it('falls back to the default settings for a project the config does not list', async () => {
    const r = await rig()
    const body = (await (await get(r, `/api/limits/providers?project=${encodeURIComponent('/elsewhere')}`)).json()) as { defaults: { runtimeMode: string } }
    expect(body.defaults.runtimeMode).toBe('auto')
  })

  it('answers 503 when the hub has no launch settings to read a catalog from', async () => {
    const r = await rig({ withLaunch: false })
    expect((await get(r, '/api/limits/providers')).status).toBe(503)
  })

  // #4011: `providers` moved into the `limits` group, so its former top-level path is gone.
  it('serves nothing at the former top-level path /api/providers', async () => {
    expect((await get(await rig(), '/api/providers')).status).toBe(404)
  })

  it('answers the limits read at the same group (the literal path does not shadow `find`)', async () => {
    expect((await get(await rig(), '/api/limits')).status).toBe(200)
  })
})
