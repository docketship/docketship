// #2061: `docketship hub serve` wiring. Every dependency is a fake (memory store, relay source, App broker, registry list); the agent is the real one over a fixture T3 database.
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgent, createT3Commands, createT3ThreadReader, createWsSocketFactory } from '../../../packages/agent/src/index.js'
import { realLoopTimers } from '../../../packages/hub/src/jittered-loop.ts'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { DEFAULT_BACKFILL_CHECK_MS, DEFAULT_BACKFILL_INTERVAL_MS, DEFAULT_BACKFILL_SPACING_MS, startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.js'
import { PUSHED_BRANCHES_QUERY } from '../../../src/producer/pr-graph/query.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { GithubInputs } from '../../../packages/hub/src/automation-github.ts'
import type { StateStore } from '../../../src/state/state-store.js'
import { REGISTERED_RUNNERS, createHubOwnerLeases, type AutomationClass } from '../../../packages/core/src/automation-owner.js'
import { githubInputsOf } from '../../../packages/hub/src/github-inputs-live.ts'
import type { Delivery, DeliverySink, DeliverySource } from '../../../src/producer/runtime/deliveries.js'
import { createFixture, fakeClient, T1 } from '../agent/agent-fixture.js'
import { createStateThreadStore } from '../../../packages/hub/src/index.ts'
import { openHubStore } from '../../../src/adapters/hub-store.ts'

const TOKEN = 'test-hub-token'
const REPO = 'acme/app'
const auth = { Authorization: `Bearer ${TOKEN}` }
const frame: { type: string } & Delivery = JSON.parse(readFileSync(new URL('../../fixtures/hub/relay-issues-frame.json', import.meta.url), 'utf8'))

/** The memory store, remembering the first argument (a key, set or log name) of every write call. #2072: the hub also reads the bridge's unprefixed keys, read-only, so a read is not recorded. */
const WRITE_METHODS = ['set', 'delete', 'setIfAbsent', 'putRecords', 'deleteRecords', 'append', 'claimLease', 'renewLease', 'releaseLease', 'claimFenced', 'writeFenced', 'releaseFenced']
function recording(store: StateStore): { store: StateStore; names: Set<string> } {
  const names = new Set<string>()
  const wrapped = new Proxy(store, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop)
      if (typeof value !== 'function' || typeof prop !== 'string' || !WRITE_METHODS.includes(prop)) return value
      return (...args: unknown[]) => {
        if (typeof args[0] === 'string') names.add(args[0])
        return value.apply(target, args)
      }
    },
  })
  return { store: wrapped, names }
}

function fakeSource(): { source: DeliverySource; emit(delivery: Delivery): void; connects: () => number } {
  let sink: DeliverySink | undefined
  let connects = 0
  return {
    source: {
      connect(next) {
        connects += 1
        sink = next
        next.connected([REPO])
        return () => {
          sink = undefined
        }
      },
    },
    emit: (delivery) => sink?.delivery(delivery),
    connects: () => connects,
  }
}

const broker: TokenBroker = {
  kind: 'app',
  tokenFor: async (repo) => (repo.toLowerCase() === REPO ? 'ghs_fake' : null),
  cachedTokenFor: () => null,
  scopedTokenFor: async (repo) => (repo.toLowerCase() === REPO ? { token: 'ghs_fake', expiresAt: 4_000_000_000_000, cached: false } : null),
}

const heldIssue: MirrorIssue = {
  number: 7,
  title: 'Hub serves the GitHub mirror',
  state: 'open',
  stateReason: null,
  body: 'The hub reads the mirror.',
  url: `https://github.com/${REPO}/issues/7`,
  updatedAt: '2026-11-04T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }],
  comments: [],
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function startServed(extra: { repos?: () => readonly string[]; allowCommands?: boolean; projects?: Array<{ dir: string; repo: string }>; hubOptions?: Partial<Parameters<typeof startHubServer>[0]> } = {}) {
  const raw = createMemoryStateStore()
  // The runners that read the row feed need the hub store the incremental derive runs over; `serveLive` always opens one. It holds the mirror's issues and PRs.
  const hubStore = openHubStore({ path: ':memory:' })
  await createHubMirrorStore(hubStore, () => undefined).saveIssues(REPO, [heldIssue], [7], [])
  const { store, names } = recording(raw)
  const relay = fakeSource()
  const hub: RunningHub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store, source: relay.source, broker, repos: extra.repos ?? (() => [REPO]), ...(extra.allowCommands === undefined ? {} : { allowCommands: extra.allowCommands }), log: () => undefined, ...(extra.projects === undefined ? {} : { rows: { projects: () => extra.projects ?? [] } }), hubStore, ...extra.hubOptions })
  cleanups.push(() => hub.stop())
  return { hub, names, relay, raw }
}

const get = (hub: RunningHub, path: string, headers: Record<string, string> = auth): Promise<Response> => fetch(`${hub.url}${path}`, { headers })

describe('hub serve (#2061)', () => {
  it('loads the machines\' saved reports before the first ledger read', async () => {
    const raw = createMemoryStateStore()
    const events: string[] = []
    const watched = new Proxy(raw, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop)
        if (typeof value !== 'function' || typeof prop !== 'string') return value
        if (prop !== 'getAllRecords' && prop !== 'getRecords' && prop !== 'get') return value
        return async (name: string, ...rest: unknown[]) => {
          if (name === 'hub:hub:reports') {
            await new Promise((resolve) => setTimeout(resolve, 80))
            events.push('reports-read')
          } else if (!name.startsWith('hub:') && !events.includes('ledger-read')) events.push('ledger-read')
          return value.call(target, name, ...rest)
        }
      },
    })
    const relay = fakeSource()
    const hub: RunningHub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: watched, source: relay.source, broker, repos: () => [REPO], log: () => undefined })
    cleanups.push(() => hub.stop())
    expect(events.indexOf('reports-read')).toBeGreaterThanOrEqual(0)
    expect(events.indexOf('reports-read')).toBeLessThan(events.indexOf('ledger-read'))
  })

  it('(#2909) reloads the machines\' saved reports within 60 s of the state store answering after a start whose first 30 s of calls failed', async () => {
    const raw = createMemoryStateStore()
    // An earlier hub process saved beta's report under the hub's key prefix.
    const earlier = createStateThreadStore(withKeyPrefix(raw, 'hub:'))
    await earlier.retain('beta', { bootId: 'b', lastSeq: 0, stale: true })
    await earlier.saveReport({ machineId: 'beta', registry: [REPO] })
    // The state store rejects every call until the test lets it answer.
    let answering = false
    const down = new Proxy(raw, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop)
        if (typeof value !== 'function' || typeof prop !== 'string') return value
        return (...args: unknown[]) => (answering ? value.apply(target, args) : Promise.reject(new Error('Command timed out')))
      },
    })
    // A virtual clock: the hub's timers fire when the test advances it, so 90 s of hub time runs in milliseconds.
    let nowMs = 0
    const due: Array<{ at: number; run: () => void; live: boolean }> = []
    const advance = async (ms: number): Promise<void> => {
      const end = nowMs + ms
      for (;;) {
        const next = due.filter((entry) => entry.live && entry.at <= end).sort((a, b) => a.at - b.at)[0]
        if (next === undefined) break
        next.live = false
        nowMs = next.at
        next.run()
        await new Promise((resolve) => setImmediate(resolve))
      }
      nowMs = end
    }
    const timers = { random: () => 0.5, schedule: (run: () => void, delayMs: number) => { const entry = { at: nowMs + delayMs, run, live: true }; due.push(entry); return () => { entry.live = false } } }
    const relay = fakeSource()
    let hub: RunningHub | undefined
    const starting = startHubServer({ port: 0, token: TOKEN, version: 'test', store: down, source: relay.source, broker, repos: () => [REPO], log: () => undefined, timers }).then((running) => { hub = running })
    for (let i = 0; i < 200 && hub === undefined; i += 1) {
      await advance(1_000)
      await new Promise((resolve) => setImmediate(resolve))
    }
    await starting
    if (hub === undefined) throw new Error('the hub did not start')
    cleanups.push(() => hub?.stop() ?? Promise.resolve())
    const reported = async (): Promise<string[]> => {
      const body = await (await get(hub as RunningHub, '/api/system/health')).text()
      return (JSON.parse(body) as { unreachable: Array<{ id: string }> }).unreachable.map((machine) => machine.id)
    }
    expect(await reported()).not.toContain('beta')
    await advance(30_000)
    answering = true
    await advance(60_000)
    expect(await reported()).toContain('beta')
  })

  it('(#2255) names a class runner as built only when the hub could build it: settle needs --allow-commands', async () => {
    const owner = { holds: async () => false }
    const off = new Set<'settle'>()
    await startServed({ allowCommands: false, hubOptions: { automationOwner: owner, builtRunners: off } })
    expect([...off]).toEqual([])
    const on = new Set<'settle'>()
    await startServed({ allowCommands: true, hubOptions: { automationOwner: owner, builtRunners: on } })
    expect([...on]).toEqual(['settle'])
  })

  it('(#2258) takes no budget lease without --allow-commands: the runner is not built, so canRun refuses the class', async () => {
    const owner = { holds: async () => false }
    const gh = { run: async () => ({ stdout: '', stderr: '' }) }
    const off = new Set<AutomationClass>()
    const { raw } = await startServed({ allowCommands: false, hubOptions: { automationOwner: owner, builtRunners: off, gh } })
    expect(off.has('budget')).toBe(false)
    const leases = createHubOwnerLeases({ store: raw, holder: 'hub', classes: ['budget'], runners: REGISTERED_RUNNERS, canRun: (cls) => off.has(cls) })
    expect(await leases.tick()).toEqual({ held: [], lost: [] })
    expect(await raw.get('automation:owner:budget')).toBeUndefined()
    const on = new Set<AutomationClass>()
    await startServed({ allowCommands: true, hubOptions: { automationOwner: owner, builtRunners: on, gh } })
    expect(on.has('budget')).toBe(true)
  })

  it('(#2256) builds the message class, and so takes its lease, only with every input wired and a gh', async () => {
    const owner = { holds: async () => false }
    const gh = { run: async () => ({ stdout: '', stderr: '' }) }
    // The hub wires the pending-request report and the receipt read (#2428) from the agent link itself; the caller wires the wake text and the nudge switch.
    const wired = { wakeText: async () => 'wake', endingNudges: false }
    const leaseOf = async (messageInputs: Record<string, unknown> | undefined, withGh = true) => {
      const built = new Set<AutomationClass>()
      await startServed({ allowCommands: true, hubOptions: { automationOwner: owner, builtRunners: built, ...(withGh ? { gh } : {}), ...(messageInputs === undefined ? {} : { messageInputs }) } as never })
      const store = createMemoryStateStore()
      const leases = createHubOwnerLeases({ store, holder: 'hub', classes: ['message'], runners: REGISTERED_RUNNERS, canRun: (cls) => built.has(cls) })
      return { built, held: (await leases.tick()).held }
    }
    const all = await leaseOf(wired)
    expect(all.built.has('message')).toBe(true)
    expect(all.held).toEqual(['message'])
    for (const missing of ['wakeText', 'endingNudges'] as const) {
      const { [missing]: _left, ...rest } = wired
      const result = await leaseOf(rest)
      expect(result.built.has('message')).toBe(false)
      expect(result.held).toEqual([])
    }
    expect((await leaseOf(wired, false)).built.has('message')).toBe(false)
    expect((await leaseOf(undefined)).built.has('message')).toBe(false)
    // An input set that names the pending-request source as missing leaves the class unbuilt.
    expect((await leaseOf({ ...wired, pendingRequests: undefined })).built.has('message')).toBe(false)
    expect((await leaseOf({ ...wired, wakeReceipt: undefined })).built.has('message')).toBe(false)
  })

  it('(#2257) builds the github class, and so takes its lease, only with every input wired', async () => {
    const owner = { holds: async () => false }
    const gh = { run: async () => ({ stdout: '', stderr: '' }) }
    const wired = { pendingRequests: () => new Set<string>(), writableEpicIds: () => false, knownEpics: () => undefined, postMergeTrigger: async () => undefined, recoverStaleChecks: async () => undefined }
    const leaseOf = async (githubInputs: GithubInputs) => {
      const built = new Set<AutomationClass>()
      await startServed({ allowCommands: true, hubOptions: { automationOwner: owner, builtRunners: built, gh, githubInputs } })
      const store = createMemoryStateStore()
      const leases = createHubOwnerLeases({ store, holder: 'hub', classes: ['github'], runners: REGISTERED_RUNNERS, canRun: (cls) => built.has(cls) })
      return { built, held: (await leases.tick()).held }
    }
    const all = await leaseOf(wired)
    expect(all.built.has('github')).toBe(true)
    expect(all.held).toEqual(['github'])
    // The hub wires the pending-request report and the stale-checks recovery from its own link and message runner; a key given as undefined replaces that default.
    for (const missing of ['pendingRequests', 'writableEpicIds', 'knownEpics', 'postMergeTrigger', 'recoverStaleChecks'] as const) {
      const result = await leaseOf({ ...wired, [missing]: undefined })
      expect(result.built.has('github')).toBe(false)
      expect(result.held).toEqual([])
    }
  })

  describe('(#2257) the live wiring of the github class (`githubInputsOf`, the call `hub serve` makes)', () => {
    const gh = { run: async () => ({ stdout: '', stderr: '' }) }
    const live = () => githubInputsOf({ projects: () => [], knownEpics: () => undefined })

    it('builds the github runner with no "not built" log line once the hub adds its own pending-request, post-merge and stale-checks inputs', async () => {
      const logs: string[] = []
      const built = new Set<AutomationClass>()
      await startServed({ allowCommands: true, hubOptions: { automationOwner: { holds: async () => false }, builtRunners: built, gh, log: (message) => void logs.push(message), githubInputs: live() } })
      expect(built.has('github')).toBe(true)
      expect(logs.filter((line) => line.includes('the github class is not built'))).toEqual([])
    })

    it('builds no github runner without a gh login, and names the unwired input in the log line when one is missing', async () => {
      const noGh = new Set<AutomationClass>()
      await startServed({ allowCommands: true, hubOptions: { automationOwner: { holds: async () => false }, builtRunners: noGh, githubInputs: live() } })
      expect(noGh.has('github')).toBe(false)
      const logs: string[] = []
      const partial = new Set<AutomationClass>()
      await startServed({ allowCommands: true, hubOptions: { automationOwner: { holds: async () => false }, builtRunners: partial, gh, log: (message) => void logs.push(message), githubInputs: { ...live(), knownEpics: undefined } } })
      expect(partial.has('github')).toBe(false)
      expect(logs).toContain('hub: the github class is not built; missing inputs: knownEpics')
    })

    it('takes automation:owner:github when the class is configured', async () => {
      const built = new Set<AutomationClass>()
      const { raw } = await startServed({ allowCommands: true, hubOptions: { automationOwner: { holds: async () => false }, builtRunners: built, gh, githubInputs: live() } })
      const leases = createHubOwnerLeases({ store: raw, holder: 'hub', classes: ['github'], runners: REGISTERED_RUNNERS, canRun: (cls) => built.has(cls) })
      expect((await leases.tick()).held).toEqual(['github'])
      expect(await raw.get('automation:owner:github')).toBe('hub')
    })
  })

  it('accepts the real agent, applies a relay frame, serves /api/system and writes only hub: keys', async () => {
    const { hub, names, relay } = await startServed()
    const fx = createFixture()
    cleanups.push(() => fx.close())
    fx.thread('thr-a', T1)
    const { client } = fakeClient()
    const agent = createAgent({
      hubUrl: `ws://127.0.0.1:${hub.port}/agent-link`,
      machineId: 'machine-1',
      agentVersion: 'test',
      t3EnvironmentId: null,
      bootId: 'boot-1',
      reader: createT3ThreadReader({ dbPath: fx.dbPath, now: () => new Date('2026-10-09T12:00:00.000Z'), warn: () => undefined }),
      commands: createT3Commands({ client, newId: () => 'id', openThread: async () => undefined, environmentId: () => null }),
      createSocket: createWsSocketFactory(TOKEN),
      timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle) },
      log: () => undefined,
      pollIntervalMs: 50,
    })
    agent.start()
    cleanups.push(() => agent.stop())

    const deadline = Date.now() + 5000
    let total = 0
    while (total < 1 && Date.now() < deadline) {
      total = ((await (await get(hub, '/api/threads')).json()) as { total: number }).total
      if (total < 1) await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(total).toBe(1)

    const { type: _type, ...delivery } = frame
    relay.emit(delivery)
    let title = ''
    while (title !== 'Hub serves the GitHub mirror (renamed)' && Date.now() < deadline) {
      title = ((await (await get(hub, `/api/repos/${REPO}/issues/7`)).json()) as { title: string }).title
      if (title !== 'Hub serves the GitHub mirror (renamed)') await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(title).toBe('Hub serves the GitHub mirror (renamed)')

    const system = await get(hub, '/api/system')
    expect(system.status).toBe(200)
    expect(await system.json()).toEqual({ ok: true, version: 'test', policy: false })

    expect(names.size).toBeGreaterThan(0)
    expect([...names].filter((name) => !name.startsWith('hub:'))).toEqual([])
  })

  it('reports a project repo the relay covers as tier live on /api/system/health', async () => {
    const { hub } = await startServed({ projects: [{ dir: '/work/app', repo: REPO }] })
    const res = await get(hub, '/api/system/health')
    expect(res.status).toBe(200)
    const health = (await res.json()) as { tier: Record<string, { kind: string; label: string }> }
    expect(health.tier['/work/app']).toEqual({ kind: 'live', label: 'live', reason: null })
  })

  it('binds 127.0.0.1 and refuses a request without the token', async () => {
    const { hub } = await startServed()
    expect(hub.host).toBe('127.0.0.1')
    expect((await get(hub, '/api/system', {})).status).toBe(401)
  })

  it('serves only the registry repos and hands out the broker token for one of them', async () => {
    const { hub } = await startServed({ repos: () => [REPO], allowCommands: true })
    expect((await get(hub, '/api/repos/other/repo/issues')).status).toBe(404)
    const token = await fetch(`${hub.url}/api/repos/${REPO}:token`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' })
    expect(token.status).toBe(200)
    expect(((await token.json()) as { token: string }).token).toBe('ghs_fake')
  })

  it('connects the relay source once and disconnects it on stop', async () => {
    const { hub, relay } = await startServed()
    expect(relay.connects()).toBe(1)
    await hub.stop()
    relay.emit({ id: 'late', repo: REPO })
    expect(await fetch(`${hub.url}/api/system`, { headers: auth }).catch(() => null)).toBeNull()
  })
})

describe('hub serve read-only phase (#2061)', () => {
  const post = (hub: RunningHub, path: string): Promise<Response> => fetch(`${hub.url}${path}`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{"text":"x"}' })
  const verbs = ['settle', 'interrupt', 'message', 'delete', 'open']

  it('answers every command verb with 403 unless started with allowCommands', async () => {
    const { hub } = await startServed()
    for (const verb of verbs) expect((await post(hub, `/api/threads/thr-a:${verb}`)).status).toBe(403)
    expect((await post(hub, `/api/repos/${REPO}:token`)).status).toBe(403)
    expect((await get(hub, '/api/threads')).status).toBe(200)
    expect((await get(hub, '/api/system')).status).toBe(200)
  })

  it('lets the command verbs through with allowCommands (an unknown thread is then 404, the token 200)', async () => {
    const { hub } = await startServed({ allowCommands: true })
    expect((await post(hub, '/api/threads/thr-a:settle')).status).toBe(404)
    expect((await post(hub, `/api/repos/${REPO}:token`)).status).toBe(200)
  })
})

describe('hub serve backfill (#2061)', () => {
  const NO_APP = 'acme/none'
  const clock = { at: 1_000_000 }
  const ghRuns: string[] = []
  const readGraph: NonNullable<Parameters<typeof startHubServer>[0]['readGraph']> = async (repo, port) => {
    await port.run(['api', 'graphql', '-f', 'query=issues'], { repo })
    return { graph: { repo, defaultBranch: 'develop', issues: [] }, cost: { total: 1, requests: 1, remaining: 4999 } }
  }
  const readWork: NonNullable<Parameters<typeof startHubServer>[0]['readWork']> = async (repo, port) => {
    await port.run(['api', 'graphql', '-f', 'query=prs'], { repo })
    return { work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }
  }
  const noAppBroker: TokenBroker = { ...broker, tokenFor: async (repo) => (repo.toLowerCase() === REPO ? 'ghs_fake' : null) }

  /** `signedOut`: a run with no installation token fails as `gh` does when its login is signed out. */
  async function startBackfilling(extra: { backfillIntervalMs?: number; backfillCheckMs?: number; signedOut?: boolean; repos?: readonly string[]; noBroker?: boolean } = {}) {
    ghRuns.length = 0
    clock.at = 1_000_000
    const lines: string[] = []
    const { signedOut = false, repos = [REPO, NO_APP], noBroker = false, ...timing } = extra
    const hub = await startHubServer({
      port: 0, token: TOKEN, version: 'test', store: createMemoryStateStore(), ...(noBroker ? {} : { broker: noAppBroker }), repos: () => repos, now: () => clock.at,
      gh: {
        run: async (args, opts) => {
          const token = opts?.env?.GH_TOKEN
          ghRuns.push(`${opts?.repo ?? ''} ${token === 'ghs_fake' ? 'app' : 'login'} ${args[3] ?? args[2] ?? ''}`)
          if (signedOut && token !== 'ghs_fake') throw Object.assign(new Error(`Command failed: gh ${args.join(' ')}\nTo get started with GitHub CLI, please run:  gh auth login`), { stderr: 'To get started with GitHub CLI, please run:  gh auth login' })
          // docketship#425: the work read also reads the repo's branches in one more GraphQL call; the fake answers it with a page of none.
          if (args.some((arg) => arg.includes('refs(refPrefix'))) return { stdout: '{"data":{"repository":{"refs":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}', stderr: '' }
          return { stdout: '{}', stderr: '' }
        },
      },
      readGraph, readWork, log: (line) => lines.push(line), sleep: async () => undefined, timers: { random: () => 0.99, schedule: realLoopTimers.schedule }, ...timing,
    })
    cleanups.push(() => hub.stop())
    return { hub, lines }
  }
  const summaries = (lines: string[]): string[] => lines.filter((line) => line.startsWith('backfill pass:'))
  const perRepo = (lines: string[], repo: string): string[] => lines.filter((line) => line.includes(`backfill ${repo}:`))
  const wait = async (check: () => boolean): Promise<void> => {
    const deadline = Date.now() + 5000
    while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  }

  it('defaults to a 15 minute staleness limit, checked every minute, with 5 seconds between two repo reads (#2632)', () => {
    expect(DEFAULT_BACKFILL_INTERVAL_MS).toBe(15 * 60_000)
    expect(DEFAULT_BACKFILL_CHECK_MS).toBe(60_000)
    expect(DEFAULT_BACKFILL_SPACING_MS).toBe(5_000)
  })

  // docketship#5156: a repo the App is not installed on reads through the gh login instead of being skipped.
  it('runs one pass at start: the covered repo reads on the installation token and the uncovered repo on the gh login', async () => {
    const { lines } = await startBackfilling()
    await wait(() => summaries(lines).length >= 1)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(summaries(lines)).toHaveLength(1)
    expect(summaries(lines)[0]).toMatch(/^backfill pass: read=2 skipped=0 failed=0 in \d+ms$/)
    const kinds = ['Accept: application/vnd.github.raw+json', 'query=issues', 'query=prs', `query=${PUSHED_BRANCHES_QUERY}`]
    expect([...ghRuns].sort()).toEqual([
      ...kinds.map((kind) => `${NO_APP} login ${kind}`), `${NO_APP} login repos/${NO_APP}/contents/verify/features`,
      ...kinds.map((kind) => `${REPO} app ${kind}`), `${REPO} app repos/${REPO}/contents/verify/features`,
    ].sort())
    expect(perRepo(lines, NO_APP)).toEqual([])
  })

  it('with no App broker, every repo reads on the gh login', async () => {
    const { lines } = await startBackfilling({ noBroker: true })
    await wait(() => summaries(lines).length >= 1)
    expect(summaries(lines)[0]).toMatch(/read=2 skipped=0 failed=0/)
    expect(ghRuns.length).toBeGreaterThan(0)
    expect(ghRuns.every((run) => run.split(' ')[1] === 'login')).toBe(true)
  })

  it('with the gh login signed out, logs one line per pass naming gh auth login, not one per repo, and keeps listening', async () => {
    const repos = [NO_APP, 'acme/two', 'acme/three']
    const { hub, lines } = await startBackfilling({ noBroker: true, signedOut: true, repos, backfillCheckMs: 20 })
    const failing = (): string[] => summaries(lines).filter((line) => line.includes('failed=3'))
    const signedOut = (): string[] => lines.filter((line) => line.includes('gh auth login'))
    await wait(() => failing().length >= 1)
    expect(signedOut()).toEqual(['backfill pass: the gh login on the hub machine is not signed in; 3 repos unread; run gh auth login there'])
    // The next pass past the staleness limit reads the three repos again and logs one more line.
    clock.at += 16 * 60_000
    await wait(() => failing().length >= 2)
    expect(signedOut()).toHaveLength(2)
    for (const repo of repos) expect(perRepo(lines, repo)).toEqual([])
    expect((await fetch(`${hub.url}/api/system/health`, { headers: auth })).status).toBe(200)
  })
})

describe('hub serve backfill staleness and spacing (#2632)', () => {
  const REPOS = ['acme/one', 'acme/two', 'acme/three']
  const clock = { at: 1_000_000 }
  const events: string[] = []
  const allBroker: TokenBroker = { ...broker, tokenFor: async () => 'ghs_fake' }
  /** The read of `acme/two` takes 10 minutes of the fake clock, so the repos after it were last read later than the first. */
  const readGraph: NonNullable<Parameters<typeof startHubServer>[0]['readGraph']> = async (repo) => {
    events.push(`read ${repo}`)
    if (repo === 'acme/two') clock.at += 10 * 60_000
    return { graph: { repo, defaultBranch: 'develop', issues: [] }, cost: { total: 1, requests: 1, remaining: 4999 } }
  }
  const readWork: NonNullable<Parameters<typeof startHubServer>[0]['readWork']> = async (repo) => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} })
  const wait = async (check: () => boolean): Promise<void> => {
    const deadline = Date.now() + 5000
    while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const reads = (): string[] => events.filter((event) => event.startsWith('read '))

  async function start(extra: { backfillCheckMs?: number; backfillSpacingMs?: number; sleep?: (ms: number) => Promise<void> } = {}) {
    events.length = 0
    clock.at = 1_000_000
    const lines: string[] = []
    const hub = await startHubServer({
      port: 0, token: TOKEN, version: 'test', store: createMemoryStateStore(), broker: allBroker, repos: () => REPOS, now: () => clock.at,
      gh: { run: async () => ({ stdout: '{}', stderr: '' }) }, readGraph, readWork, log: (line) => lines.push(line),
      sleep: async (ms) => void events.push(`sleep ${ms}`), ...extra,
    })
    cleanups.push(() => hub.stop())
    return { hub, lines }
  }

  it('reads the covered repos one at a time with the spacing between two reads, and no wait before the first or after the last', async () => {
    await start()
    await wait(() => reads().length >= 3)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(events).toEqual(['read acme/one', 'sleep 5000', 'read acme/two', 'sleep 5000', 'read acme/three'])
  })

  it('reads the repos of the page\'s Refresh button one at a time with the spacing between two reads, and answers queued at once (#2647)', async () => {
    const { hub } = await start({ backfillSpacingMs: 7000 })
    await wait(() => reads().length >= 3)
    await new Promise((resolve) => setTimeout(resolve, 50))
    events.length = 0
    // The pass's last read ended a spacing ago, so the click's first read waits for nothing (#2651).
    clock.at += 7000
    const res = await fetch(`${hub.url}/api/system:refresh`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ queued: true })
    await wait(() => reads().length >= 3)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(events).toEqual(['read acme/one', 'sleep 7000', 'read acme/two', 'sleep 7000', 'read acme/three'])
  })

  it('starts no second run of the Refresh button\'s reads while an earlier click\'s are still going (#2647)', async () => {
    let gate: Promise<void> | undefined
    const { hub } = await start({ backfillSpacingMs: 7000, sleep: async (ms) => { events.push(`sleep ${ms}`); await gate } })
    await wait(() => reads().length >= 3)
    await new Promise((resolve) => setTimeout(resolve, 50))
    events.length = 0
    clock.at += 7000
    let release: () => void = () => undefined
    gate = new Promise<void>((resolve) => { release = resolve })
    const click = (): Promise<Response> => fetch(`${hub.url}/api/system:refresh`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: '{}' })
    // The first click reads acme/one, then waits at the gate; the second click arrives during that wait.
    expect((await click()).status).toBe(200)
    await wait(() => events.includes('sleep 7000'))
    expect((await click()).status).toBe(200)
    release()
    await wait(() => reads().length >= 3)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(events.filter((event) => event.startsWith('sleep '))).toEqual(['sleep 7000', 'sleep 7000'])
  })

  it('starts the first read of a Refresh click during a backfill pass backfillSpacingMs after the pass\'s latest read (#2651)', async () => {
    const times: Array<{ repo: string; at: number }> = []
    const timedGraph: typeof readGraph = async (repo, ...rest) => {
      times.push({ repo, at: clock.at })
      return readGraph(repo, ...rest)
    }
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    events.length = 0
    clock.at = 1_000_000
    const hub = await startHubServer({
      port: 0, token: TOKEN, version: 'test', store: createMemoryStateStore(), broker: allBroker, repos: () => ['acme/one', 'acme/two'], now: () => clock.at,
      gh: { run: async () => ({ stdout: '{}', stderr: '' }) }, readGraph: timedGraph, readWork, log: () => undefined, backfillSpacingMs: 120_000,
      // The pass reads acme/one, then waits at the gate before acme/two; the click arrives during that wait, past acme/one's 60 s read cooldown but inside the spacing.
      sleep: async (ms) => { await gate; clock.at += ms },
    })
    cleanups.push(() => hub.stop())
    await wait(() => times.length >= 1)
    clock.at += 61_000
    const res = await fetch(`${hub.url}/api/system:refresh`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(200)
    release()
    await wait(() => times.length >= 4)
    await new Promise((resolve) => setTimeout(resolve, 100))
    // Pass: one, two. Click: one, two. No two reads, whichever caller starts them, sit closer than the spacing.
    expect(times.map((read) => read.repo)).toEqual(['acme/one', 'acme/two', 'acme/one', 'acme/two'])
    const readEnd = (index: number): number => times[index]!.at + (times[index]!.repo === 'acme/two' ? 10 * 60_000 : 0)
    for (let i = 1; i < times.length; i += 1) expect(times[i]!.at - readEnd(i - 1)).toBeGreaterThanOrEqual(120_000)
  })

  it('does not read a repo whose last read is newer than the staleness limit, and reads one past it alone', async () => {
    const { lines } = await start({ backfillCheckMs: 20 })
    await wait(() => reads().length >= 3)
    const first = events.length
    await wait(() => lines.filter((line) => line.startsWith('backfill pass:')).length >= 4)
    expect(events.length).toBe(first)
    // The first repo is now 16 minutes past its read, the other two 6: only the first is past the 15 minute limit.
    clock.at += 6 * 60_000
    await wait(() => reads().length >= 4)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(events.slice(first)).toEqual(['read acme/one'])
  })
})

describe('withKeyPrefix', () => {
  it('prefixes every key, record set and log name, and reads its own values back', async () => {
    const raw = createMemoryStateStore()
    const { store: seen, names } = recording(raw)
    const store = withKeyPrefix(seen, 'hub:')
    await store.set('a', 1)
    expect(await store.get('a')).toBe(1)
    expect(await store.setIfAbsent('b', 2)).toBe(true)
    await store.putRecords('set', { x: { n: 1 } })
    expect(await store.getAllRecords('set')).toEqual({ x: { n: 1 } })
    expect(await store.getRecords('set', ['x'])).toEqual({ x: { n: 1 } })
    expect(await store.deleteRecords('set', ['x'])).toBe(1)
    const cursor = await store.append('log', { e: 1 })
    expect(await store.readAfter('log', '0')).toEqual([{ cursor, entry: { e: 1 } }])
    expect(await store.lastCursor('log')).toBe(cursor)
    expect(await store.firstCursor('log')).toBe(cursor)
    expect(await store.claimLease('lease', 'me', 1000)).toBe(true)
    expect(await store.renewLease('lease', 'me', 1000)).toBe(true)
    expect(await store.releaseLease('lease', 'me')).toBe(true)
    expect(await store.delete('a')).toBe(true)
    expect([...names].sort()).toEqual(['hub:a', 'hub:b', 'hub:lease', 'hub:log', 'hub:set'])
    expect(await raw.get('a')).toBeUndefined()
  })
})

describe('hub serve stop with a gh read in flight (#4018)', () => {
  const wait = async (check: () => boolean): Promise<void> => {
    const deadline = Date.now() + 5000
    while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const readGraph: NonNullable<Parameters<typeof startHubServer>[0]['readGraph']> = async (repo, port) => {
    await port.run(['api', '--paginate', `repos/${repo}/issues`], { repo })
    return { graph: { repo, defaultBranch: 'develop', issues: [] }, cost: { total: 1, requests: 1, remaining: 4999 } }
  }
  const readWork: NonNullable<Parameters<typeof startHubServer>[0]['readWork']> = async (repo) => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} })

  /** A `gh` whose read never ends by itself (a paginated issue list on a large repo): it settles only when its abort signal fires, as a killed child does. */
  function hangingGh() {
    const signals: Array<AbortSignal | undefined> = []
    const gh = {
      run: (_args: readonly string[], opts?: { signal?: AbortSignal }) =>
        new Promise<{ stdout: string; stderr: string }>((_resolve, reject) => {
          signals.push(opts?.signal)
          opts?.signal?.addEventListener('abort', () => reject(new Error('killed')), { once: true })
        }),
    }
    return { gh, signals }
  }

  it('aborts the read after the grace period, so a hub whose backfill is mid-read exits', async () => {
    const { gh, signals } = hangingGh()
    const lines: string[] = []
    const hub = await startHubServer({
      port: 0, token: TOKEN, version: 'test', store: createMemoryStateStore(), broker, repos: () => [REPO], gh, readGraph, readWork, log: (line) => lines.push(line),
      sleep: async () => undefined, timers: { random: () => 0.99, schedule: realLoopTimers.schedule }, stopGraceMs: 50,
    })
    await wait(() => signals.length >= 1)
    expect(signals.every((signal) => signal?.aborted === false)).toBe(true)
    await hub.stop()
    await wait(() => signals[0]?.aborted === true)
    expect(signals[0]?.aborted).toBe(true)
    await wait(() => lines.some((line) => line.startsWith('backfill pass:')))
    expect(lines.filter((line) => line.startsWith('backfill pass:'))).toHaveLength(1)
  })

  it('leaves a read that ends inside the grace period alone: its pass reports no failure', async () => {
    const signals: Array<AbortSignal | undefined> = []
    const lines: string[] = []
    const gh = { run: async (_args: readonly string[], opts?: { signal?: AbortSignal }) => { signals.push(opts?.signal); return { stdout: '{}', stderr: '' } } }
    const hub = await startHubServer({
      port: 0, token: TOKEN, version: 'test', store: createMemoryStateStore(), broker, repos: () => [REPO], gh, readGraph, readWork, log: (line) => lines.push(line),
      sleep: async () => undefined, timers: { random: () => 0.99, schedule: realLoopTimers.schedule }, stopGraceMs: 50,
    })
    await wait(() => lines.some((line) => line.startsWith('backfill pass:')))
    await hub.stop()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(signals[0]).toBeInstanceOf(AbortSignal)
    expect(lines.filter((line) => line.startsWith('backfill pass:'))[0]).toMatch(/failed=0/)
  })
})
