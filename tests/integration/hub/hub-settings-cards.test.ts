// docketship#2360: the hub serves the Settings cards' reads and writes with the bridge's response bodies: `limits`, `model-select`, `repo-settings`, `autostart-repos`, `templates` and `views`.
// A write lands in the shared `prefs` set under the key the bridge's own store writes, so each test reads it back through the bridge's `limitsFromPrefs`, `ModelSelectSchema` or `createSharedPrefs`
// over the same memory store. Templates and views run over real files in a temp directory. No test touches Redis, `gh` or T3.
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createRowWrites } from '../../../packages/hub/src/row-writes.ts'
import { readSharedPrefs } from '../../../packages/hub/src/settings-services.ts'
import { DEFAULT_THRESHOLD, tableFor } from '../../../src/model-select/table.js'
import { ModelSelectSchema } from '../../../src/config/config.js'
import type { ModelSelectConfig } from '../../../src/model-select/types.js'
import { limitsFromPrefs } from '../../../src/limits/store.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createSharedPrefs } from '../../helpers/shared-prefs.js'
import type { StateStore } from '../../../src/state/state-store.js'
import { createTemplateOps } from '../../../src/templates/template-ops.js'
import { createViewOps } from '../../../src/templates/view-ops.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const NOW = new Date('2026-11-07T12:00:00.000Z')
const HOST = 'venus'
const SETTINGS = { modelSelection: { instanceId: 'claude', model: 'opus' }, runtimeMode: 'auto' as const, interactionMode: 'default' as const }
const PROVIDERS = [{ instanceId: 'claude', label: 'Claude', models: [{ model: 'opus', label: 'Opus' }] }]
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
  dir: string
}

interface RigOptions {
  allowCommands?: boolean
  policy?: boolean
  files?: boolean
  viewerRole?: 'maintainer' | 'member'
  /** Names a default config path, which the role check reads before it syncs; the path holds nothing. */
  defaultConfig?: boolean
  /** docketship#2500: the hub machine's last reported load and cores. */
  load?: { one: number; cores: number } | null
  /** docketship#3005: the machines whose agents are connected, besides the hub machine. */
  connected?: string[]
  /** docketship#5110: the `modelSelect` block of `config.json`, which the Settings view layers the saved override over. */
  modelSelect?: ModelSelectConfig
}

async function rig(options: RigOptions = {}): Promise<Rig> {
  const shared = createMemoryStateStore()
  const state = createMemoryStateStore()
  const dir = mkdtempSync(join(tmpdir(), 'hub-cards-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const github = createHubGithub({ store: state, repos: ['acme/app', 'acme/lib'] })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const writes = options.allowCommands === false ? undefined : createRowWrites({ store: shared, now: () => NOW, warn: () => undefined, host: 'hub-test' })
  const localConfigPath = join(dir, 'local.json')
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    github,
    link,
    allowCommands: options.allowCommands !== false,
    rows: {
      now: () => NOW,
      projects: () => PROJECTS,
      ...(options.policy === false ? {} : { policy: () => ({ repos: { 'acme/app': { autostart: { max: 2, labels: ['story'] } } } as never }) }),
      ...(writes === undefined ? {} : { writes }),
    },
    settings: {
      readPrefs: () => readSharedPrefs(shared),
      host: HOST,
      ...(options.modelSelect === undefined ? {} : { modelSelect: () => options.modelSelect }),
      ...(options.load === undefined ? {} : { load: () => options.load ?? null }),
      ...(options.connected === undefined ? {} : { connectedMachines: () => options.connected ?? [] }),
      autostartLaunches: () => [
        { threadId: 't1', subjectKey: 'story:acme/app#1', machine: 'Venus', attemptedAt: '2026-11-07T11:30:00.000Z' },
        { threadId: 't2', subjectKey: 'story:acme/app#2', machine: 'mars', attemptedAt: '2026-11-07T11:40:00.000Z' },
        { threadId: 't3', subjectKey: 'story:acme/app#3', machine: 'venus', attemptedAt: '2026-11-07T09:00:00.000Z' },
      ],
      ...(options.files === false
        ? {}
        : {
            templates: createTemplateOps({ personalDir: join(dir, 'templates'), source: async () => [], repoOfProject: (project) => (project === '/work/app' ? 'acme/app' : null) }),
            views: createViewOps({ localConfigPath, ...(options.defaultConfig === true ? { defaultConfigPath: join(dir, 'default-config') } : {}), viewer: async () => ({ login: 'example-owner', role: options.viewerRole ?? 'maintainer', readOnly: false }) }),
          }),
    },
    launch: { defaultMachine: HOST, config: { default: SETTINGS, projects: {}, providers: PROVIDERS } },
  })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  return { base, shared, dir }
}

const get = (r: Rig, path: string): Promise<Response> => fetch(`${r.base}${path}`, { headers: auth })
const post = (r: Rig, path: string, body: unknown = {}): Promise<Response> => fetch(`${r.base}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body) })
const records = async (r: Rig): Promise<Record<string, string>> => Object.fromEntries(Object.entries(await r.shared.getAllRecords('prefs')).map(([key, record]) => [key, (record as { value: string }).value]))

/** A bridge's view of the shared prefs: the same module a bridge runs. */
async function bridgePrefs(shared: StateStore) {
  const prefs = createSharedPrefs({ store: shared, file: { all: () => ({}) }, warn: () => undefined, waitMs: 20 })
  await prefs.start()
  cleanups.push(() => prefs.stop())
  return prefs
}

describe('limits', () => {
  it('answers the bridge view for an empty store: the defaults in force, this machine\'s count of the last hour and no peer', async () => {
    const r = await rig()
    const res = await get(r, '/api/limits')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      limits: {},
      forMachine: 'venus',
      machines: ['venus'],
      effective: { machineMaxThreads: 4, totalMaxThreads: null, machineAutostartsPerHour: 20, totalAutostartsPerHour: null, autostartPausedAt: null, reserveSlots: 2 },
      usage: { running: 0, autostartsLastHour: 1 },
      peer: { url: null, state: 'none' },
      owner: true,
      problems: [],
      file: 'the shared store (settings:thread-limits)',
    })
  })

  // docketship#2500: the load limit is a field of the machine's limits, and the view says why starts wait.
  it('saves machine.maxLoad into the machine key, which `limitsFromPrefs` reads, and rejects a load limit of 0', async () => {
    const r = await rig()
    const prefs = await bridgePrefs(r.shared)
    const res = await post(r, '/api/limits:save', { machine: { maxLoad: 9.5 } })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { limits: unknown }).limits).toEqual({ machine: { maxLoad: 9.5 } })
    await expect.poll(() => prefs.all()['settings:thread-limits:venus'], { timeout: 3000 }).toBe(JSON.stringify({ maxLoad: 9.5 }))
    expect((await post(r, '/api/limits:save', { machine: { maxLoad: 0 } })).status).toBe(400)
  })

  // docketship#2951: the reserve is thread slots kept for James's own threads, one number across machines, in the `total` block.
  it('saves total.reserveSlots into the shared key, reads it back as effective.reserveSlots (default 2), and rejects a negative reserve', async () => {
    const r = await rig()
    const prefs = await bridgePrefs(r.shared)
    const res = await post(r, '/api/limits:save', { total: { reserveSlots: 3 } })
    expect(res.status).toBe(200)
    const view = (await res.json()) as { limits: unknown; effective: { reserveSlots: number } }
    expect(view.limits).toEqual({ total: { reserveSlots: 3 } })
    expect(view.effective.reserveSlots).toBe(3)
    await expect.poll(() => prefs.all()['settings:thread-limits'], { timeout: 3000 }).toBe(JSON.stringify({ total: { reserveSlots: 3 } }))
    expect((await post(r, '/api/limits:save', { total: { reserveSlots: -1 } })).status).toBe(400)
  })

  // docketship#2890: the admit load per core and the free-memory floor are fields of the machine's limits.
  it('saves machine.admitLoadPerCore and machine.minFreeMemoryGb into the machine key and reads them back, and rejects an admit load of 0 or a negative floor', async () => {
    const r = await rig()
    const prefs = await bridgePrefs(r.shared)
    const res = await post(r, '/api/limits:save', { machine: { admitLoadPerCore: 0.9, minFreeMemoryGb: 2.5 } })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { limits: unknown }).limits).toEqual({ machine: { admitLoadPerCore: 0.9, minFreeMemoryGb: 2.5 } })
    await expect.poll(() => prefs.all()['settings:thread-limits:venus'], { timeout: 3000 }).toBe(JSON.stringify({ admitLoadPerCore: 0.9, minFreeMemoryGb: 2.5 }))
    expect((await post(r, '/api/limits:save', { machine: { admitLoadPerCore: 0 } })).status).toBe(400)
    expect((await post(r, '/api/limits:save', { machine: { minFreeMemoryGb: -1 } })).status).toBe(400)
  })

  // docketship#3005: the hub admits on measured CPU busy time, a machine-block field like the admit load per core.
  it('saves machine.admitCpuBusy into the machine key and reads it back, and rejects 0 or a value over 1', async () => {
    const r = await rig()
    const res = await post(r, '/api/limits:save', { machine: { admitCpuBusy: 0.8 } })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { limits: unknown }).limits).toEqual({ machine: { admitCpuBusy: 0.8 } })
    expect((await records(r))['settings:thread-limits:venus']).toBe(JSON.stringify({ admitCpuBusy: 0.8 }))
    expect((await post(r, '/api/limits:save', { machine: { admitCpuBusy: 0 } })).status).toBe(400)
    expect((await post(r, '/api/limits:save', { machine: { admitCpuBusy: 1.5 } })).status).toBe(400)
  })

  // docketship#3005: `limits:save` could write only the hub host's block; a `forMachine` field names another connected machine whose block it writes.
  describe('a save for another connected machine', () => {
    it('writes that machine\'s block, leaves the hub machine\'s and the shared keys alone, and answers that machine\'s view', async () => {
      const r = await rig({ connected: ['venus', 'beta'] })
      await r.shared.putRecords('prefs', { 'settings:thread-limits:venus': { value: JSON.stringify({ maxThreads: 3 }) } })
      const res = await post(r, '/api/limits:save', { forMachine: 'beta', machine: { admitLoadPerCore: 1, admitCpuBusy: 0.8 } })
      expect(res.status).toBe(200)
      const view = (await res.json()) as { limits: unknown; forMachine: string; machines: string[] }
      expect(view.limits).toEqual({ machine: { admitLoadPerCore: 1, admitCpuBusy: 0.8 } })
      expect(view.forMachine).toBe('beta')
      expect(view.machines).toEqual(['venus', 'beta'])
      expect(await records(r)).toEqual({
        'settings:thread-limits:venus': JSON.stringify({ maxThreads: 3 }),
        'settings:thread-limits:beta': JSON.stringify({ admitLoadPerCore: 1, admitCpuBusy: 0.8 }),
      })
    })

    it('reads that machine\'s block with GET /api/limits?machine=beta', async () => {
      const r = await rig({ connected: ['venus', 'beta'] })
      await r.shared.putRecords('prefs', { 'settings:thread-limits:beta': { value: JSON.stringify({ maxLoad: 30 }) } })
      const view = (await (await get(r, '/api/limits?machine=beta')).json()) as { limits: unknown; forMachine: string }
      expect(view.limits).toEqual({ machine: { maxLoad: 30 } })
      expect(view.forMachine).toBe('beta')
    })

    it('rejects a machine that is not connected with a 400 that names it', async () => {
      const r = await rig({ connected: ['venus'] })
      const res = await post(r, '/api/limits:save', { forMachine: 'saturn', machine: { maxLoad: 9 } })
      expect(res.status).toBe(400)
      expect(JSON.stringify(await res.json())).toContain('saturn')
      expect(await records(r)).toEqual({})
    })

    it('lists the hub machine and each connected machine in the plain view', async () => {
      const r = await rig({ connected: ['beta'] })
      const view = (await (await get(r, '/api/limits')).json()) as { machines: string[]; forMachine: string }
      expect(view.machines).toEqual(['venus', 'beta'])
      expect(view.forMachine).toBe('venus')
    })
  })

  it('the view carries the load limit and "Starts wait: load <n> is above <limit>" while the machine\'s reported load is above it', async () => {
    const held = await rig({ load: { one: 31, cores: 12 } })
    const body = (await (await get(held, '/api/limits')).json()) as { effective: { maxLoad?: number; loadHold?: string } }
    expect(body.effective).toMatchObject({ maxLoad: 24, loadHold: 'Starts wait: load 31 is above 24' })
    const calm = await rig({ load: { one: 3, cores: 12 } })
    const ok = (await (await get(calm, '/api/limits')).json()) as { effective: { maxLoad?: number; loadHold?: string } }
    expect(ok.effective.maxLoad).toBe(24)
    expect(ok.effective.loadHold).toBeUndefined()
  })

  it('saves into the keys the bridge store writes, so `limitsFromPrefs` reads the same limits', async () => {
    const r = await rig()
    const prefs = await bridgePrefs(r.shared)
    const body = { machine: { maxThreads: 6, autostartsPerHour: 10 }, total: { maxThreads: 9 }, peerUrl: 'http://mars:8974' }
    const res = await post(r, '/api/limits:save', body)
    expect(res.status).toBe(200)
    const view = (await res.json()) as { limits: unknown; effective: { machineMaxThreads: number; totalMaxThreads: number | null } }
    expect(view.limits).toEqual(body)
    expect(view.effective).toMatchObject({ machineMaxThreads: 6, totalMaxThreads: 9 })
    expect(await records(r)).toEqual({
      'settings:thread-limits': JSON.stringify({ total: { maxThreads: 9 }, peerUrl: 'http://mars:8974' }),
      'settings:thread-limits:venus': JSON.stringify({ maxThreads: 6, autostartsPerHour: 10 }),
    })
    await expect.poll(() => prefs.all()['settings:thread-limits:venus'], { timeout: 3000 }).toBeDefined()
    expect(limitsFromPrefs(prefs.all(), HOST)).toEqual({ limits: body, problems: [] })
  })

  it('keeps the autostart pause in force across a save that does not carry it', async () => {
    const r = await rig()
    await r.shared.putRecords('prefs', {
      'settings:thread-limits': { value: JSON.stringify({ total: { maxThreads: 9, autostartPausedAt: '2026-11-07T10:00:00.000Z' } }) },
      'settings:thread-limits:venus': { value: JSON.stringify({ maxThreads: 3, autostartPausedAt: '2026-11-07T10:30:00.000Z' }) },
    })
    const res = await post(r, '/api/limits:save', { machine: { maxThreads: 5 }, total: { maxThreads: 8 } })
    expect(res.status).toBe(200)
    expect(await records(r)).toEqual({
      'settings:thread-limits': JSON.stringify({ total: { maxThreads: 8, autostartPausedAt: '2026-11-07T10:00:00.000Z' } }),
      'settings:thread-limits:venus': JSON.stringify({ maxThreads: 5, autostartPausedAt: '2026-11-07T10:30:00.000Z' }),
    })
  })

  it('removes a key whose block the save leaves empty', async () => {
    const r = await rig()
    await post(r, '/api/limits:save', { machine: { maxThreads: 6 }, total: { maxThreads: 9 } })
    await post(r, '/api/limits:save', { machine: { maxThreads: 6 } })
    expect(await records(r)).toEqual({ 'settings:thread-limits:venus': JSON.stringify({ maxThreads: 6 }) })
  })

  it('answers 400 with the field and stores nothing for a value the schema rejects', async () => {
    const r = await rig()
    const res = await post(r, '/api/limits:save', { machine: { maxThreads: 0 }, peerUrl: 'ftp://x' })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { message: string }).message).toContain('machine.maxThreads')
    expect(await records(r)).toEqual({})
  })

  it('reports a stored value that cannot be used as a problem', async () => {
    const r = await rig()
    await r.shared.putRecords('prefs', { 'settings:thread-limits': { value: '{not json' } })
    const view = (await (await get(r, '/api/limits')).json()) as { problems: string[] }
    expect(view.problems).toHaveLength(1)
    expect(view.problems[0]).toContain('Thread limits in the shared store are not used')
  })

  it('resets the shared limits and this machine\'s block, and leaves another machine\'s block', async () => {
    const r = await rig()
    await r.shared.putRecords('prefs', {
      'settings:thread-limits': { value: '{"total":{"maxThreads":9}}' },
      'settings:thread-limits:venus': { value: '{"maxThreads":6}' },
      'settings:thread-limits:mars': { value: '{"maxThreads":2}' },
    })
    const res = await post(r, '/api/limits:reset')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(await records(r)).toEqual({ 'settings:thread-limits:mars': '{"maxThreads":2}' })
  })
})

describe('model-select', () => {
  it('answers the bridge view with the built-in table, the catalog and no override', async () => {
    const r = await rig()
    const res = await get(r, '/api/limits/model-select')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      threshold: DEFAULT_THRESHOLD,
      table: tableFor(undefined),
      overridden: false,
      defaults: { threshold: DEFAULT_THRESHOLD, table: tableFor(undefined) },
      providers: PROVIDERS,
      subscriptions: [],
    })
  })

  it('answers the config\'s kinds entry when the saved override names no kinds (#5110)', async () => {
    const r = await rig({ modelSelect: { kinds: { 'o/r': 'general' }, accounts: { 'a@b.c': 'claude-2' } } })
    await r.shared.putRecords('prefs', { 'settings:model-select': { value: JSON.stringify({ threshold: 40 }) } })
    const body = (await (await get(r, '/api/limits/model-select')).json()) as { kinds?: unknown; accounts?: unknown; overridden: boolean }
    expect(body.overridden).toBe(true)
    expect(body.kinds).toEqual({ 'o/r': 'general' })
    expect(body.accounts).toEqual({ 'a@b.c': 'claude-2' })
  })

  it('answers the config\'s threshold and table cell when the saved override omits them, and keeps them as the defaults (#5110)', async () => {
    const cell = { instanceId: 'claude', model: 'haiku' }
    const r = await rig({ modelSelect: { threshold: 30, table: { menial: { claude: cell } } } })
    await r.shared.putRecords('prefs', { 'settings:model-select': { value: JSON.stringify({ table: { deep: { claude: { instanceId: 'claude', model: 'opus' } } } }) } })
    const body = (await (await get(r, '/api/limits/model-select')).json()) as { threshold: number; table: Record<string, { claude: unknown }>; defaults: { threshold: number; table: Record<string, { claude: unknown }> } }
    expect(body.threshold).toBe(30)
    expect(body.table.menial?.claude).toEqual(cell)
    expect(body.table.deep?.claude).toEqual({ instanceId: 'claude', model: 'opus' })
    expect(body.defaults.threshold).toBe(30)
    expect(body.defaults.table.menial?.claude).toEqual(cell)
    expect(body.defaults.table.deep?.claude).toEqual(tableFor(undefined).deep.claude)
  })

  it('saves into settings:model-select, warns for a model the catalog does not list and keeps the accounts in force', async () => {
    const r = await rig()
    const prefs = await bridgePrefs(r.shared)
    await r.shared.putRecords('prefs', { 'settings:model-select': { value: JSON.stringify({ accounts: { 'a@b.c': 'claude-2' } }) } })
    const config = { threshold: 55, table: { daily: { claude: { instanceId: 'claude', model: 'sonnet' } } } }
    const res = await post(r, '/api/limits/model-select:save', config)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { threshold: number; overridden: boolean; warnings: string[]; table: Record<string, { claude: unknown }> }
    expect(body.threshold).toBe(55)
    expect(body.overridden).toBe(true)
    // docketship#5100: a `daily` cell stored before the kind split still fills both daily rows.
    expect(body.table['daily-coding']?.claude).toEqual({ instanceId: 'claude', model: 'sonnet' })
    expect(body.table['daily-general']?.claude).toEqual({ instanceId: 'claude', model: 'sonnet' })
    expect(body.warnings).toHaveLength(1)
    expect(body.warnings[0]).toContain('daily/claude')
    expect(await records(r)).toEqual({ 'settings:model-select': JSON.stringify({ ...config, accounts: { 'a@b.c': 'claude-2' } }) })
    await expect.poll(() => prefs.all()['settings:model-select'], { timeout: 3000 }).toBeDefined()
    expect(ModelSelectSchema.parse(JSON.parse(prefs.all()['settings:model-select'] ?? 'null'))).toEqual({ ...config, accounts: { 'a@b.c': 'claude-2' } })
  })

  it('saves the four rows and kinds, and a later save keeps the kinds it does not name (#5100)', async () => {
    const r = await rig()
    const config = {
      threshold: 55,
      kinds: { 'o/r': 'general' },
      table: {
        'daily-coding': { claude: { instanceId: 'claude', model: 'sonnet' } },
        'daily-general': { claude: { instanceId: 'claude', model: 'opus' } },
      },
    }
    const res = await post(r, '/api/limits/model-select:save', config)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { table: Record<string, { claude: { model: string } }> }
    expect(body.table['daily-coding']?.claude.model).toBe('sonnet')
    expect(body.table['daily-general']?.claude.model).toBe('opus')
    expect(JSON.parse((await records(r))['settings:model-select'] ?? '{}')).toEqual(config)

    await post(r, '/api/limits/model-select:save', { threshold: 60, table: { deep: { claude: { instanceId: 'claude', model: 'opus' } } } })
    const saved = JSON.parse((await records(r))['settings:model-select'] ?? '{}') as { kinds?: Record<string, string> }
    expect(saved.kinds).toEqual({ 'o/r': 'general' })
  })

  it('answers 400 and stores nothing for a threshold outside 0 to 100', async () => {
    const r = await rig()
    const res = await post(r, '/api/limits/model-select:save', { threshold: 101 })
    expect(res.status).toBe(400)
    expect(await records(r)).toEqual({})
  })

  it('resets the override', async () => {
    const r = await rig()
    await post(r, '/api/limits/model-select:save', { threshold: 55 })
    expect(await (await post(r, '/api/limits/model-select:reset')).json()).toEqual({ ok: true })
    expect(await records(r)).toEqual({})
    expect(((await (await get(r, '/api/limits/model-select')).json()) as { overridden: boolean }).overridden).toBe(false)
  })

  it('answers 404 at the path before the move', async () => {
    const r = await rig()
    expect((await get(r, '/api/model-select')).status).toBe(404)
    expect((await post(r, '/api/model-select:save', { threshold: 55 })).status).toBe(404)
    expect((await post(r, '/api/model-select:reset')).status).toBe(404)
  })
})

describe('repo-settings', () => {
  it('lists the registry repos with their switches, reading repos:disabled', async () => {
    const r = await rig()
    await r.shared.putRecords('prefs', { 'repos:disabled': { value: '["acme/lib"]' } })
    // docketship#2362: the one repo-settings service lists the repos the hub serves, in the allowlist's spelling, each with its read health (tests/integration/hub/hub-misc-routes.test.ts).
    expect(await (await get(r, '/api/repo-settings')).json()).toMatchObject([
      { repo: 'acme/app', enabled: true },
      { repo: 'acme/lib', enabled: false },
    ])
  })

  it('turns a repo off in repos:disabled, in any case, and back on, and answers the list as it stands', async () => {
    const r = await rig()
    const off = await post(r, '/api/repo-settings:switch', { repo: 'ACME/app', enabled: false })
    expect(off.status).toBe(200)
    expect(await off.json()).toMatchObject([{ repo: 'acme/app', enabled: false }, { repo: 'acme/lib', enabled: true }])
    // No instant: the owner's own switch raises no card that offers to undo it.
    expect(await records(r)).toEqual({ 'repos:disabled': '["acme/app"]', 'repo-off-at:acme/app': '' })
    await post(r, '/api/repo-settings:switch', { repo: 'acme/app', enabled: true })
    await post(r, '/api/repo-settings:switch', { repo: 'acme/app', enabled: false, remind: true })
    expect((await records(r))['repo-off-at:acme/app']).toBe(NOW.toISOString())
    const on = await post(r, '/api/repo-settings:switch', { repo: 'Acme/App', enabled: true })
    expect(await on.json()).toMatchObject([{ repo: 'acme/app', enabled: true }, { repo: 'acme/lib', enabled: true }])
    expect(await records(r)).toEqual({ 'repos:disabled': '[]', 'repo-off-at:acme/app': '' })
  })

  it('answers 404 for a repo the hub does not serve and 400 for a body with no enabled boolean', async () => {
    const r = await rig()
    expect((await post(r, '/api/repo-settings:switch', { repo: 'x/y', enabled: false })).status).toBe(404)
    expect((await post(r, '/api/repo-settings:switch', { repo: 'acme/lib' })).status).toBe(400)
    expect(await records(r)).toEqual({})
  })
})

describe('autostart-repos', () => {
  it('answers set false with no repos while autostart:repos is unset', async () => {
    const r = await rig()
    expect(await (await get(r, '/api/repos/autostart')).json()).toEqual({ set: false, repos: [] })
  })

  it('saves the lowercase, de-duplicated list into autostart:repos and reads it back with the repo policy', async () => {
    const r = await rig()
    const res = await post(r, '/api/repos/autostart:save', { repos: ['ACME/lib', 'Acme/App', 'acme/lib'] })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(await records(r)).toEqual({ 'autostart:repos': '["acme/lib","acme/app"]' })
    const view = (await (await get(r, '/api/repos/autostart')).json()) as { set: boolean; repos: Array<{ repo: string; position: number; max: number; labels: string[]; running: number }> }
    expect(view.set).toBe(true)
    expect(view.repos.map((e) => [e.repo, e.position, e.max, e.labels, e.running])).toEqual([
      ['acme/lib', 0, expect.any(Number), expect.any(Array), 0],
      ['Acme/App', 1, 2, ['story'], 0],
    ])
  })

  it('answers 400 naming a repo the registry does not list, and stores nothing', async () => {
    const r = await rig()
    const res = await post(r, '/api/repos/autostart:save', { repos: ['acme/lib', 'x/y'] })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { message: string }).message).toContain('x/y')
    expect(await records(r)).toEqual({})
  })

  it('answers 400 for a body with no repos array', async () => {
    expect((await post(await rig(), '/api/repos/autostart:save', { repos: 'acme/lib' })).status).toBe(400)
  })

  it('answers 404 at the old top-level path for the read and the save', async () => {
    const r = await rig()
    expect((await get(r, '/api/autostart-repos')).status).toBe(404)
    expect((await post(r, '/api/autostart-repos:save', { repos: ['acme/lib'] })).status).toBe(404)
  })
})

describe('templates', () => {
  it('lists every action with its default text, source and variables', async () => {
    const r = await rig()
    const res = await get(r, `/api/templates?project=${encodeURIComponent('/work/app')}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { repo: string | null; templates: Array<{ action: string; label: string; source: string; text: string; variables: Array<{ kind: string; names: string[] }> }> }
    expect(body.repo).toBe('acme/app')
    expect(body.templates.map((t) => t.action)).toEqual(['start', 'answer', 'review', 'unblock', 'thread', 'wake', 'reconfirm', 'verify', 'define', 'repro'])
    expect(body.templates[0]).toMatchObject({ source: 'default', variables: expect.any(Array) })
    expect(body.templates[0]?.text.length).toBeGreaterThan(0)
  })

  it('lists every name each default text uses, the ones only some rows supply under `some` (Start: parent, goalMarker)', async () => {
    const body = (await (await get(await rig(), `/api/templates?project=${encodeURIComponent('/work/app')}`)).json()) as { templates: Array<{ action: string; text: string; variables: Array<{ names: string[]; some?: string[] }> }> }
    for (const t of body.templates) {
      const listed = new Set(t.variables.flatMap((v) => [...v.names, ...(v.some ?? [])]))
      const used = [...t.text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!)
      expect({ action: t.action, missing: used.filter((name) => !listed.has(name)) }).toEqual({ action: t.action, missing: [] })
    }
    const start = body.templates.find((t) => t.action === 'start')!
    expect(start.variables[0]?.some).toEqual(expect.arrayContaining(['goalMarker', 'parent']))
  })

  it('writes the personal copy to <personalDir>/<action>.md and removes it', async () => {
    const r = await rig()
    const file = join(r.dir, 'templates', 'start.md')
    expect((await post(r, '/api/templates:save', { action: 'start', text: 'Work {{id}}' })).status).toBe(200)
    expect(readFileSync(file, 'utf8')).toBe('Work {{id}}')
    expect(await (await post(r, '/api/templates:reset', { action: 'start' })).json()).toEqual({ ok: true })
    expect(existsSync(file)).toBe(false)
  })

  it('answers 400 for an empty text and for an unknown action, and writes nothing', async () => {
    const r = await rig()
    expect((await post(r, '/api/templates:save', { action: 'start', text: '  ' })).status).toBe(400)
    expect((await post(r, '/api/templates:save', { action: 'nope', text: 'x' })).status).toBe(400)
    expect(existsSync(join(r.dir, 'templates'))).toBe(false)
  })

  it('answers 501 when the hub has no template directory', async () => {
    const r = await rig({ files: false })
    expect((await get(r, '/api/templates')).status).toBe(501)
  })
})

describe('views', () => {
  const VIEW = { name: 'mine', view: null, viewEpic: null, groupBy: 'state', sort: null, filter: 'x' }

  it('saves a personal view into local.json and lists it as personal', async () => {
    const r = await rig()
    expect((await post(r, '/api/views:save', VIEW)).status).toBe(200)
    expect(JSON.parse(readFileSync(join(r.dir, 'local.json'), 'utf8'))).toMatchObject({ views: [VIEW] })
    expect(await (await get(r, '/api/views')).json()).toEqual({ views: [{ ...VIEW, source: 'personal' }] })
  })

  it('removes a personal view', async () => {
    const r = await rig()
    await post(r, '/api/views:save', VIEW)
    expect((await post(r, '/api/views:delete', { name: 'mine' })).status).toBe(200)
    expect(await (await get(r, '/api/views')).json()).toEqual({ views: [] })
  })

  it('answers 400 for a view id that is not built in', async () => {
    const r = await rig()
    expect((await post(r, '/api/views:save', { ...VIEW, view: 'not-a-view' })).status).toBe(400)
  })

  it('answers 409 for a publish when the hub has no default config', async () => {
    const r = await rig()
    await post(r, '/api/views:save', VIEW)
    expect((await post(r, '/api/views:share', { name: 'mine' })).status).toBe(409)
  })

  it('answers 403 for a publish and for a shared delete by a viewer who is not a maintainer', async () => {
    const r = await rig({ viewerRole: 'member', defaultConfig: true })
    await post(r, '/api/views:save', VIEW)
    const publish = await post(r, '/api/views:share', { name: 'mine' })
    expect(publish.status).toBe(403)
    expect(((await publish.json()) as { message: string }).message).toBe('publishing a view needs the maintainer role; example-owner is member')
    expect((await post(r, '/api/views:delete', { name: 'mine', source: 'shared' })).status).toBe(403)
  })

  it('answers 501 when the hub has no personal config', async () => {
    const r = await rig({ files: false })
    expect((await get(r, '/api/views')).status).toBe(501)
  })
})

describe('a read-only hub', () => {
  it.each([
    ['/api/limits:save', { machine: { maxThreads: 6 } }],
    ['/api/limits:reset', {}],
    ['/api/limits/model-select:save', { threshold: 55 }],
    ['/api/limits/model-select:reset', {}],
    ['/api/repo-settings:switch', { repo: 'acme/lib', enabled: false }],
    ['/api/repos/autostart:save', { repos: ['acme/lib'] }],
    ['/api/templates:save', { action: 'start', text: 'x' }],
    ['/api/templates:reset', { action: 'start' }],
    ['/api/views:save', { name: 'mine', view: null, viewEpic: null, groupBy: 'state', sort: null, filter: '' }],
    ['/api/views:delete', { name: 'mine' }],
    ['/api/views:share', { name: 'mine' }],
  ])('answers 403 for POST %s and stores nothing', async (path, body) => {
    const r = await rig({ allowCommands: false })
    expect((await post(r, path, body)).status).toBe(403)
    expect(await records(r)).toEqual({})
    expect(existsSync(join(r.dir, 'local.json'))).toBe(false)
    expect(existsSync(join(r.dir, 'templates'))).toBe(false)
  })

  it('still answers the reads', async () => {
    const r = await rig({ allowCommands: false })
    for (const path of ['/api/limits', '/api/limits/model-select', '/api/repo-settings', '/api/repos/autostart', '/api/templates', '/api/views']) expect((await get(r, path)).status).toBe(200)
  })
})

describe('authentication', () => {
  it('answers 401 without the bearer token', async () => {
    const r = await rig()
    expect((await fetch(`${r.base}/api/limits`)).status).toBe(401)
  })
})
