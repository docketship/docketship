// The hub's `system/health` service: the page's `PageHealth`, built by the bridge's own `buildPageHealth` from the hub's sources
// (the GitHub mirror, the machines' reports, the registry's projects, the policy). No test spawns `gh` or reaches the network.
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { afterAll, describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.js'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore, type ThreadStore } from '../../../packages/hub/src/index.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import type { HealthOptions } from '../../../packages/hub/src/health-service.ts'
import { serviceSchemas } from '../../../packages/hub/src/schemas.ts'
import { environmentLabelsOf } from '../../../packages/hub/src/serve-live.ts'
import { createHealth } from '../../../src/core/health.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { RelayHealth } from '../../../src/github-app/relay-health.js'
import type { DeliverySink, DeliverySource } from '../../../src/producer/runtime/deliveries.js'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createSqliteStateStore } from '../../../src/state/sqlite-state-store.js'
import { storeProbeOf, type StoreHealth } from '../../../src/state/store-health.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
const NOW = new Date('2026-11-05T12:00:00.000Z')
const APP = 'acme/app'
const EMPTY = 'acme/empty'

const issue: MirrorIssue = {
  number: 7, title: 'Hub serves health', state: 'open', stateReason: null, body: '## Done when\n- [ ] it works\n', url: `https://github.com/${APP}/issues/7`,
  updatedAt: '2026-11-04T08:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: [{ name: 'story', color: '0e8a16' }], comments: [],
}
const pr: MirrorPr = { number: 40, title: 'feat: health', state: 'open', draft: false, baseRef: 'develop', headRef: 'story/7-health', headSha: 'a'.repeat(40), updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'success' }

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const PROJECTS = [{ dir: '/work/app/', repo: APP }, { dir: '/work/empty', repo: EMPTY }]
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'tok', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'tok', expiresAt: Date.UTC(2030, 0, 1), cached: false }) }

interface HubOptions {
  /** While true the backfill's GitHub reads throw. */
  failing?: { read: boolean; message?: string }
  /** The allowlist the hub serves; a test edits it in place. */
  repos?: string[]
  noReader?: boolean
  machineLabel?: (id: string) => string
  /** The clock rows and health read; a test moves it. */
  clock?: { at: Date }
  derive?: typeof deriveRows
  /** Hand the registry projects to `rows.projects` only, as the live hub does with `trackedProjectsOf(registryProjects(...))`. */
  projectsViaRows?: boolean
  /** The config's environment id -> label map, as the live hub builds it from `environments` and `localLabel`. */
  environmentLabels?: () => Record<string, string>
  /** The repos (lowercase) switched off in Settings; a test edits it in place. */
  disabled?: string[]
  /** The hub's relay: whether one is configured and which repos it covers. */
  relay?: { configured: boolean; covers: (repo: string) => boolean }
  /** More issues in the APP mirror. */
  extraIssues?: MirrorIssue[]
  /** The hub's log lines. */
  log?: (line: string) => void
  /** docketship#5122: the state store probe and the loop that arms it. */
  store?: HealthOptions['store']
  loop?: HealthOptions['loop']
}

const hub = async (options: HubOptions = {}) => {
  const registry = createHealth(() => NOW)
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  await mirror.saveIssues(APP, [issue, ...(options.extraIssues ?? [])], [7, ...(options.extraIssues ?? []).map((i) => i.number)], [])
  await mirror.savePrs(APP, [pr], [40], [])
  await mirror.saveMeta(APP, { repo: APP, defaultBranch: 'develop', etag: null, ext: { branches: [{ name: 'develop', sha: 'b'.repeat(40), checks: 'failure' }] } })
  await mirror.saveIssues(EMPTY, [], [], [])
  await mirror.savePrs(EMPTY, [], [], [])
  await mirror.saveMeta(EMPTY, { repo: EMPTY, defaultBranch: 'main', etag: null })
  const failing = options.failing ?? { read: false }
  const repos = options.repos ?? [APP, EMPTY]
  const clock = options.clock ?? { at: NOW }
  const github = createHubGithub({
    store: state,
    repos: () => repos,
    ...(options.disabled === undefined ? {} : { disabledRepos: () => options.disabled! }),
    health: registry,
    ...(options.noReader === true ? {} : { gh: { run: async () => ({ stdout: '{}', stderr: '' }) }, broker }),
    cooldownMs: 0,
    readGraph: async (repo) => {
      if (failing.read) throw new Error(failing.message ?? 'GitHub answered 502')
      return { graph: { repo, defaultBranch: 'develop', issues: [] }, cost: { total: 1, requests: 1, remaining: 4999, resetAt: '2026-11-05T13:00:00Z' } }
    },
    readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
  })
  const threadStore: ThreadStore = createMemoryThreadStore()
  const link = createAgentLink({ store: threadStore, timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    github,
    link,
    ...(options.log === undefined ? {} : { log: options.log }),
    rows: { now: () => clock.at, ...(options.machineLabel === undefined ? {} : { machineLabel: options.machineLabel }), ...(options.projectsViaRows === true ? { projects: () => PROJECTS } : {}), ...(options.derive === undefined ? {} : { derive: options.derive }), policy: () => ({ repos: { [EMPTY]: { ...DEFAULT_REPO_POLICY, autoMerge: true }, [APP]: DEFAULT_REPO_POLICY } }) },
    health: { registry, ...(options.projectsViaRows === true ? {} : { projects: () => PROJECTS }), ...(options.environmentLabels === undefined ? {} : { environmentLabels: options.environmentLabels }), ...(options.relay === undefined ? {} : { relay: options.relay }), ...(options.store === undefined ? {} : { store: options.store }), ...(options.loop === undefined ? {} : { loop: options.loop }) },
  })
  const { server, base, port } = await listenHub(app)
  servers.push(server)
  return { app, github, registry, repos, clock, port, base }
}

const healthOf = async (base: string, query = ''): Promise<Record<string, unknown>> => {
  const res = await fetch(`${base}/api/system/health${query}`, { headers: auth })
  expect(res.status).toBe(200)
  return (await res.json()) as Record<string, unknown>
}

/** A raw agent socket that says hello with a registry, so the hub holds a report for the machine. */
const connect = async (port: number): Promise<WebSocket> => {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: auth })
  await new Promise((resolve) => socket.once('open', resolve))
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: null, bootId: 'b', lastSeq: 0, registry: [APP, EMPTY] }))
  return socket
}

const until = async (base: string, done: (health: Record<string, unknown>) => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (done(await healthOf(base))) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('health never reached the expected state')
}

describe('hub system/health (PageHealth)', () => {
  // reqts/card-contract.md: a needs-you card that breaks the card contract is counted in `cards.failing` and logged once.
  // docketship#224: the card builder strips every stacked class tag, so the broken card carries the boilerplate answer line instead.
  it('counts a needs-you card that breaks the card contract, and logs it once', async () => {
    const marker = `<!-- conductor: ${JSON.stringify({ status: 'needs-input', reason: 'which table? Answer: a thread takes your answer. Claude recommends A, because it is the live one.' })} -->\n## Done when\n- [ ] it works\n`
    const bad: MirrorIssue = { ...issue, number: 8, title: 'Pick a table', body: marker, parent: { number: 9, state: 'open', labels: ['epic'] }, url: `https://github.com/${APP}/issues/8` }
    const epic: MirrorIssue = { ...issue, number: 9, title: 'EPIC: tables', body: '## Done when\n- [ ] tables\n', url: `https://github.com/${APP}/issues/9`, labels: [{ name: 'epic', color: '5319e7' }] }
    const logs: string[] = []
    const { base } = await hub({ extraIssues: [epic, bad], log: (line) => logs.push(line) })
    for (let read = 0; read < 2; read += 1) expect((await fetch(`${base}/api/rows`, { headers: auth })).status).toBe(200)
    const cards = (await healthOf(base)).cards as { checked: number; failing: number; examples: Array<{ key: string; problems: string[] }> }
    expect(cards.failing).toBe(1)
    expect(cards.checked).toBeGreaterThanOrEqual(1)
    expect(cards.examples).toHaveLength(1)
    expect(cards.examples[0]!.key).toBe(`story:${APP}#8`)
    expect(cards.examples[0]!.problems.join()).toMatch(/boilerplate/)
    expect(logs.filter((line) => line.startsWith('card contract: '))).toHaveLength(1)
  })
  it('reports no failing card when every needs-you card holds the contract', async () => {
    const { base } = await hub()
    expect((await fetch(`${base}/api/rows`, { headers: auth })).status).toBe(200)
    const cards = (await healthOf(base)).cards as { failing: number; examples: unknown[] }
    expect(cards.failing).toBe(0)
    expect(cards.examples).toEqual([])
  })
  it('serves every PageHealth field', async () => {
    const { base, port } = await hub()
    const agent = await connect(port)
    await until(base, (h) => (h.t3 as unknown[]).length === 0)
    const health = await healthOf(base)
    agent.close()
    expect(Object.keys(health).sort()).toEqual(['asOf', 'autoMergeNoPrRows', 'automations', 'buildError', 'cards', 'down', 'environmentLabels', 'environments', 'github', 'relay', 'store', 't3', 'tier', 'unreachable'])
    expect(health.asOf).toBe(NOW.toISOString())
    expect(health.github).toBeNull()
    expect(health.t3).toEqual([])
    expect(health.environments).toEqual([{ key: 'env:acme/app@develop', repo: APP, branch: 'develop', sha: 'b'.repeat(40), checks: 'failure', project: '/work/app' }])
    expect(health.unreachable).toEqual([])
    expect(health.environmentLabels).toEqual({})
    expect(health.down).toEqual([])
    expect(health.buildError).toBeNull()
    expect(health.autoMergeNoPrRows).toEqual([EMPTY])
    expect(Object.keys(health.tier as object).sort()).toEqual(['/work/app/', '/work/empty'])
    expect((health.tier as Record<string, { kind: string }>)['/work/app/']?.kind).toBe('poll')
  })

  it('filters tier by the project query, normalized like the bridge', async () => {
    const { base } = await hub()
    const health = await healthOf(base, `?project=${encodeURIComponent('/work/app/')}`)
    expect(Object.keys(health.tier as object)).toEqual(['/work/app/'])
    expect((health.environments as unknown[]).length).toBe(1)
    const other = await healthOf(base, '?project=/work/empty')
    expect(other.environments).toEqual([])
  })

  it('reads t3 as a network problem when no agent has reported', async () => {
    const { base } = await hub()
    const health = await healthOf(base)
    expect(health.t3).toEqual([{ kind: 'network' }])
    expect(health.unreachable).toEqual([])
  })

  it('lists a machine whose agent disconnected as unreachable', async () => {
    const { base, port } = await hub()
    const agent = await connect(port)
    await until(base, (h) => (h.t3 as unknown[]).length === 0)
    agent.close()
    await until(base, (h) => (h.unreachable as unknown[]).length === 1)
    const health = await healthOf(base)
    expect(health.unreachable).toEqual([{ id: 'beta', label: 'beta', reason: 'The agent is disconnected' }])
    expect(health.t3).toEqual([{ kind: 'network' }])
  })

  it('reads the registry projects from rows.projects when health gets none, so tier and the project filter work on the live wiring', async () => {
    const { base } = await hub({ projectsViaRows: true })
    const health = await healthOf(base, '?project=/work/app')
    expect(Object.keys(health.tier as object)).toEqual(['/work/app/'])
    expect((health.environments as Array<{ project: string }>).map((e) => e.project)).toEqual(['/work/app'])
  })

  it('reports a failed GitHub backfill as a repo-unreadable problem and a degraded github (never down), and clears both after a good read', async () => {
    const failing = { read: true }
    const { base, github, registry } = await hub({ failing })
    await expect(github.refreshRepo(APP, { whole: true })).rejects.toThrow()
    const down = await healthOf(base)
    expect(down.github).toMatchObject({ kind: 'repo-unreadable', repo: APP, tracker: `github ${APP}` })
    expect(down.down).toEqual([])
    expect(registry.status('github')).toBe('degraded')
    expect(registry.entries().find((e) => e.id === 'github')?.reason).toContain(APP)
    failing.read = false
    await github.refreshRepo(APP, { whole: true })
    const up = await healthOf(base)
    expect(up.github).toBeNull()
    expect(up.down).toEqual([])
    expect(registry.status('github')).toBe('up')
  })

  it('lists a dependency the hub registry holds down, such as its Redis store', async () => {
    const { base, registry } = await hub()
    registry.set('store', 'down', 'hub connection error: ECONNREFUSED')
    const health = await healthOf(base)
    expect(health.down).toEqual([{ id: 'store', reason: 'hub connection error: ECONNREFUSED', since: NOW.toISOString() }])
  })

  it('reports the error of a failed rows derive as buildError without running a derive, and clears it once a derive works', async () => {
    const broken = { on: true }
    let derives = 0
    const derive: typeof deriveRows = (sources, at, cache) => {
      derives += 1
      if (broken.on) throw new Error('derive exploded')
      return deriveRows(sources, at, cache)
    }
    const clock = { at: NOW }
    const { base } = await hub({ derive, clock })
    expect((await healthOf(base)).buildError).toBeNull()
    expect(derives).toBe(0)
    expect((await fetch(`${base}/api/rows`, { headers: auth })).status).toBe(500)
    await fetch(`${base}/api/rows`, { headers: auth })
    expect(derives).toBe(1)
    expect((await healthOf(base)).buildError).toBe('derive exploded')
    expect(derives).toBe(1)
    broken.on = false
    clock.at = new Date(NOW.getTime() + 10_000)
    expect((await fetch(`${base}/api/rows`, { headers: auth })).status).toBe(200)
    expect((await healthOf(base)).buildError).toBeNull()
  })

  it('serves the registry down entries and the failure as buildError when the mirror read throws', async () => {
    const { base, github, registry } = await hub()
    registry.set('store', 'down', 'hub connection error: ECONNREFUSED')
    github.mirror.issues = async () => {
      throw new Error('Connection is closed.')
    }
    const health = await healthOf(base)
    expect(health.buildError).toBe('Connection is closed.')
    expect(health.down).toEqual([{ id: 'store', reason: 'hub connection error: ECONNREFUSED', since: NOW.toISOString() }])
    expect(health.environments).toEqual([])
  })

  it('names a repo no App installation covers without marking github down, so other repos\' automation keeps running', async () => {
    const failing = { read: true, message: 'No GitHub App installation covers the requested repo' }
    const { base, github, registry } = await hub({ failing })
    await expect(github.refreshRepo(APP, { whole: true })).rejects.toThrow()
    const health = await healthOf(base)
    expect(health.github).toMatchObject({ kind: 'repo-unreadable', repo: APP, message: 'No GitHub App installation covers the requested repo' })
    expect(health.down).toEqual([])
    expect(registry.status('github')).toBe('up')
    failing.message = 'GitHub answered 502'
    await expect(github.refreshRepo(EMPTY, { whole: true })).rejects.toThrow()
    expect((await healthOf(base)).down).toEqual([])
    expect(registry.status('github')).toBe('degraded')
    expect(registry.entries().find((e) => e.id === 'github')?.reason).toContain(EMPTY)
  })

  it('drops a repo switched off in Settings from the problem and the degraded github', async () => {
    const disabled: string[] = []
    const failing = { read: true, message: 'No GitHub App installation covers the requested repo' }
    const { base, github, registry } = await hub({ failing, disabled })
    await expect(github.refreshRepo(APP, { whole: true })).rejects.toThrow()
    failing.message = 'GitHub answered 502'
    await expect(github.refreshRepo(EMPTY, { whole: true })).rejects.toThrow()
    expect(registry.status('github')).toBe('degraded')
    disabled.push(APP, EMPTY)
    const health = await healthOf(base)
    expect(health.github).toBeNull()
    expect(health.down).toEqual([])
    expect(registry.status('github')).toBe('up')
  })

  it('reports a rate-limited read as rate-limited with the last good reset time', async () => {
    const failing = { read: false, message: 'gh: API rate limit exceeded' }
    const { base, github, registry } = await hub({ failing })
    await github.refreshRepo(APP, { whole: true })
    failing.read = true
    await expect(github.refreshRepo(APP, { whole: true })).rejects.toThrow()
    const health = await healthOf(base)
    expect(health.github).toEqual({ kind: 'rate-limited', resetAt: '2026-11-05T13:00:00Z' })
    expect(health.down).toEqual([])
    expect(registry.status('github')).toBe('degraded')
    expect(registry.entries().find((e) => e.id === 'github')?.reason).toBe('rate limited until 2026-11-05T13:00:00Z')
  })

  it('records a failure when the hub has no GitHub reader', async () => {
    const { base, github } = await hub({ noReader: true })
    await github.refreshRepo(APP, { whole: true })
    expect((await healthOf(base)).github).toMatchObject({ kind: 'repo-unreadable', repo: APP, message: 'This hub has no GitHub reader configured' })
  })

  it('picks the failing repo in allowlist order and drops a repo that left the allowlist', async () => {
    const { base, github, repos } = await hub({ failing: { read: true } })
    await expect(github.refreshRepo(APP, { whole: true })).rejects.toThrow()
    await expect(github.refreshRepo(EMPTY, { whole: true })).rejects.toThrow()
    repos.reverse()
    expect((await healthOf(base)).github).toMatchObject({ repo: EMPTY })
    repos.splice(0, repos.length, APP)
    expect((await healthOf(base)).github).toMatchObject({ repo: APP })
    repos.splice(0, repos.length)
    expect((await healthOf(base)).github).toBeNull()
  })

  it('shows a machine label, never the raw machine id, for an unreachable agent', async () => {
    const { base, port } = await hub({ machineLabel: (id) => (id === 'beta' ? 'Beta' : id) })
    const agent = await connect(port)
    await until(base, (h) => (h.t3 as unknown[]).length === 0)
    agent.close()
    await until(base, (h) => (h.unreachable as unknown[]).length === 1)
    const health = await healthOf(base)
    expect(health.unreachable).toEqual([{ id: 'beta', label: 'Beta', reason: 'The agent is disconnected' }])
    expect(health.environmentLabels).toEqual({ beta: 'Beta' })
  })

  it('keys environmentLabels by the config environment id, as the bridge does, so a launch on m2 finds its label', async () => {
    const labels = { local: 'This machine', m2: 'Beta' }
    const { base, port } = await hub({ environmentLabels: () => labels, machineLabel: (id) => id })
    const agent = await connect(port)
    await until(base, (h) => (h.t3 as unknown[]).length === 0)
    const health = await healthOf(base)
    agent.close()
    expect(health.environmentLabels).toEqual(labels)
  })

  it('builds the labels from the config as the bridge does: local plus each remote environment by id', () => {
    expect(environmentLabelsOf({ localLabel: 'Alpha', environments: [{ id: 'm2', label: 'Beta' }] })).toEqual({ local: 'Alpha', m2: 'Beta' })
    expect(environmentLabelsOf({})).toEqual({ local: 'This machine' })
  })

  it('reports a repo the relay covers as live and any other repo as polling with the reason', async () => {
    const { base } = await hub({ relay: { configured: true, covers: (repo) => repo === APP } })
    const tier = (await healthOf(base)).tier as Record<string, { kind: string; label: string; reason: string | null }>
    expect(tier['/work/app/']).toEqual({ kind: 'live', label: 'live', reason: null })
    expect(tier['/work/empty']?.kind).toBe('poll')
    expect(tier['/work/empty']?.reason).toContain('does not cover this repo')
  })

  it('names a hub with no relay as polling by backfill, not as a hub that cannot say', async () => {
    const { base } = await hub()
    const tier = (await healthOf(base)).tier as Record<string, { kind: string; label: string; reason: string | null }>
    expect(tier['/work/app/']?.kind).toBe('poll')
    expect(tier['/work/app/']?.label).toBe('poll 15m')
    expect(tier['/work/app/']?.reason).toContain('No event source is configured')
  })

  it('rejects an unknown query key with 400 and documents the service', async () => {
    const { base } = await hub()
    const res = await fetch(`${base}/api/system/health?bogus=1`, { headers: auth })
    expect(res.status).toBe(400)
    expect(Object.keys(serviceSchemas.system)).toEqual(['find', 'get', 'refresh', 'revoke', 'presence', 'fix-error'])
  })
})

// docketship#5123: `relay` on the page header health, fed by the one sink the served hub hands its delivery source.
describe('hub system/health: the relay', () => {
  const SESSION = '/data/hub-relay-session'
  const serve = async (source?: DeliverySource) =>
    startHubServer({ port: 0, token: TOKEN, version: 'test', store: createMemoryStateStore(), repos: () => [], log: () => undefined, ledgerPollMs: 5_000, now: () => NOW.getTime(), ...(source === undefined ? {} : { source, relaySessionPath: SESSION }) })
  const relayOf = async (base: string): Promise<RelayHealth> => (await healthOf(base)).relay as RelayHealth

  it('reads off on a hub with no delivery source', async () => {
    const served = await serve()
    try {
      expect(await relayOf(served.url)).toEqual({ configured: false, status: 'off', connected: false, connectedAt: null, lastDeliveryAt: null, deliveries: 0, repos: [], sessionPath: null, reason: null })
    } finally {
      await served.stop()
    }
  })

  it('reports the connect, the covered repos, a delivery and the close with its reason', async () => {
    let sink: DeliverySink | undefined
    const served = await serve({ connect: (given) => { sink = given; return () => undefined } })
    try {
      expect(await relayOf(served.url)).toMatchObject({ configured: true, status: 'down', connected: false, sessionPath: SESSION, reason: 'the relay has not connected since the hub started' })
      sink!.connected(['owner/repo'])
      expect(await relayOf(served.url)).toMatchObject({ status: 'up', connected: true, connectedAt: NOW.toISOString(), repos: ['owner/repo'], lastDeliveryAt: null, reason: null })
      sink!.delivery({ id: 'g-1', repo: 'owner/repo' })
      expect(await relayOf(served.url)).toMatchObject({ lastDeliveryAt: NOW.toISOString(), deliveries: 1 })
      sink!.connected([], { reason: 'closed with code 1006' })
      expect(await relayOf(served.url)).toMatchObject({ status: 'down', connected: false, repos: [], lastDeliveryAt: NOW.toISOString(), reason: 'closed with code 1006' })
    } finally {
      await served.stop()
    }
  })

  it('serves a null relay from an app whose health options carry no relay status', async () => {
    const { base } = await hub()
    expect((await healthOf(base)).relay).toBeNull()
  })
})

// docketship#5122: `store` on the page header health.
describe('hub system/health: the state store', () => {
  const dirs: string[] = []
  afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })))
  const tempFile = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'store-health-'))
    dirs.push(dir)
    return join(dir, 'state.sqlite')
  }
  // A frozen clock: a loaded machine cannot push the probe past the 500 ms line.
  const frozen = { now: () => NOW.getTime() }
  const storeOf = async (base: string): Promise<StoreHealth | null> => (await healthOf(base)).store as StoreHealth | null

  it('reports a sqlite file up with its last write on a served hub, then down with the sqlite message once the file is read-only', async () => {
    const path = tempFile()
    const first = createSqliteStateStore({ path })
    const served = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: first, repos: () => [], log: () => undefined, ledgerPollMs: 5_000, storeProbe: storeProbeOf(`sqlite:${path}`, first, frozen) })
    try {
      expect(await storeOf(served.url)).toMatchObject({ backend: 'sqlite', status: 'up', path, reason: null, lastWriteAt: NOW.toISOString() })
    } finally {
      await served.stop()
    }
    chmodSync(path, 0o444)
    const reopened = createSqliteStateStore({ path })
    try {
      const { base } = await hub({ store: storeProbeOf(`sqlite:${path}`, reopened, frozen) })
      expect(await storeOf(base)).toMatchObject({ backend: 'sqlite', status: 'down', reason: 'attempt to write a readonly database', lastWriteAt: NOW.toISOString() })
    } finally {
      await reopened.close()
    }
  })

  const upAt = (latencyMs: number): StoreHealth => ({ backend: 'sqlite', status: 'up', latencyMs, lastOkAt: NOW.toISOString(), lastWriteAt: NOW.toISOString(), freeBytes: 1, path: '/data/state.sqlite', reason: null })

  it('serves the held result, and a read of one older than 10 s starts one probe and returns the previous result', async () => {
    let probes = 0
    const clock = { at: NOW }
    const { base } = await hub({ clock, store: async () => upAt((probes += 1)) })
    expect((await storeOf(base))?.latencyMs).toBe(1)
    clock.at = new Date(NOW.getTime() + 9_000)
    expect((await storeOf(base))?.latencyMs).toBe(1)
    expect(probes).toBe(1)
    clock.at = new Date(NOW.getTime() + 11_000)
    expect((await storeOf(base))?.latencyMs).toBe(1)
    expect((await storeOf(base))?.latencyMs).toBe(2)
    expect(probes).toBe(2)
  })

  it('probes on a 10 s loop and stops the loop at teardown', async () => {
    let probes = 0
    const loops: Array<{ run: () => unknown; periodMs: number; stopped: boolean }> = []
    const { app, base } = await hub({
      store: async () => upAt((probes += 1)),
      loop: (run, periodMs) => {
        const armed = { run, periodMs, stopped: false }
        loops.push(armed)
        return () => void (armed.stopped = true)
      },
    })
    expect(loops.map((l) => l.periodMs)).toEqual([10_000])
    await loops[0]!.run()
    await loops[0]!.run()
    expect(probes).toBe(2)
    expect((await storeOf(base))?.latencyMs).toBe(2)
    await app.teardown()
    expect(loops[0]!.stopped).toBe(true)
  })

  it('reports backend memory and up on a hub with no probe, and null where the store is Redis', async () => {
    const bare = await hub()
    expect(await storeOf(bare.base)).toEqual({ backend: 'memory', status: 'up', latencyMs: null, lastOkAt: null, lastWriteAt: null, freeBytes: null, path: null, reason: null })
    const redis = await hub({ store: null })
    expect(await storeOf(redis.base)).toBeNull()
  })
})
