// #2072: the hub's transition sync from the bridges. Machines' agents report their registry repos and their picker.db launches over the agent link; the hub
// reads the bridges' shared ledger from Redis through a read-only, unprefixed view. Every dependency is a fake: a memory store, fake T3 readers, no network.
import { afterEach, describe, expect, it } from 'vitest'
import { createAgent, createT3Commands, createWsSocketFactory, type Agent, type AgentOptions } from '../../../packages/agent/src/index.js'
import { createAgentLink, createHubApp, createMemoryThreadStore, type AgentLink } from '../../../packages/hub/src/index.ts'
import { createHubLedger, readOnlyView, unionRepos } from '../../../packages/hub/src/ledger-sync.ts'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { deriveRows } from '../../../src/core/derive.js'
import { nextDisabledValue } from '../../../src/state/prefs-store.js'
import type { LaunchRecord, LedgerSnapshot, Row } from '../../../src/core/model.js'
import { graphFromMirror, workFromMirror } from '../../../src/github-mirror/adapters/picker.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import { issueFactsFromGraph, prSnapshotsFromWorkGraph, workGraphOf } from '../../../packages/hub/src/github-read/github-source.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.js'
import { fakeClient } from '../agent/agent-fixture.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
const HUB_REPO = 'Acme/App'
const BETA_FIRST = 'beta/thing'
const BETA_SECOND = 'BETA/Thing'

const issue = (number: number, labels: string[]): MirrorIssue => ({
  number,
  title: `Story ${number}`,
  state: 'open',
  stateReason: null,
  body: `## Done when\n- [ ] it works (${number})\n`,
  url: `https://github.com/x/y/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: labels.map((name) => ({ name, color: '0e8a16' })),
  comments: [],
})
const STORIES = [issue(7, ['story', 'approved']), issue(8, ['story', 'approved'])]
const metaOf = (repo: string): MirrorMeta => ({ repo, defaultBranch: 'develop', etag: null })

const WRITE_METHODS = ['set', 'delete', 'setIfAbsent', 'putRecords', 'deleteRecords', 'append', 'claimLease', 'renewLease', 'releaseLease', 'claimFenced', 'writeFenced', 'releaseFenced']

/** The memory store, remembering `method key` of every write call. */
function recording(store: StateStore): { store: StateStore; writes: string[] } {
  const writes: string[] = []
  const wrapped = new Proxy(store, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop)
      if (typeof value !== 'function' || typeof prop !== 'string' || !WRITE_METHODS.includes(prop)) return value
      return (...args: unknown[]) => {
        writes.push(`${prop} ${String(args[0])}`)
        return value.apply(target, args)
      }
    },
  })
  return { store: wrapped, writes }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const until = async <T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> => {
  const deadline = Date.now() + 5000
  for (;;) {
    const value = await read()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`condition not met; last value ${JSON.stringify(value).slice(0, 400)}`)
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

async function startHub(seed: (raw: StateStore) => Promise<void> = async () => undefined) {
  const raw = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') })
  for (const repo of [HUB_REPO, BETA_FIRST]) {
    await mirror.saveIssues(repo, [...STORIES], STORIES.map((i) => i.number), [])
    await mirror.savePrs(repo, [], [], [])
    await mirror.saveMeta(repo, metaOf(repo))
  }
  await seed(raw)
  const { store, writes } = recording(raw)
  const hub: RunningHub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store, repos: () => [HUB_REPO], log: () => undefined, ledgerPollMs: 20 })
  cleanups.push(() => hub.stop())
  return { hub, raw, writes }
}

function startAgent(hub: RunningHub, machineId: string, extra: Partial<AgentOptions>): Agent {
  const { client } = fakeClient()
  const agent = createAgent({
    hubUrl: `ws://127.0.0.1:${hub.port}/agent-link`,
    machineId,
    agentVersion: 'test',
    t3EnvironmentId: null,
    bootId: `boot-${machineId}`,
    reader: { read: async () => ({ threads: [], problem: null }) },
    commands: createT3Commands({ client, newId: () => 'id', openThread: async () => undefined, environmentId: () => null }),
    createSocket: createWsSocketFactory(TOKEN),
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle) },
    log: () => undefined,
    pollIntervalMs: 0,
    syncIntervalMs: 0,
    ...extra,
  })
  agent.start()
  cleanups.push(() => agent.stop())
  return agent
}

const status = async (hub: RunningHub, path: string): Promise<number> => (await fetch(`${hub.url}${path}`, { headers: auth })).status
const rowsOf = async (hub: RunningHub): Promise<Row[]> => ((await (await fetch(`${hub.url}/api/rows?$limit=100`, { headers: auth })).json()) as { data: Row[] }).data

describe('unionRepos (#2072)', () => {
  it('keeps the hub spelling over a machine spelling, else the first reported, in the order first seen', () => {
    expect(unionRepos(['Acme/App'], [['acme/app', 'beta/thing'], ['BETA/Thing', 'gamma/x']])).toEqual(['Acme/App', 'beta/thing', 'gamma/x'])
    expect(unionRepos([], [['BETA/Thing'], ['beta/thing']])).toEqual(['BETA/Thing'])
    expect(unionRepos(['a/b'], [])).toEqual(['a/b'])
  })
})

describe('readOnlyView (#2072)', () => {
  it('passes every read through and throws on every write, delete, lease and fenced call without changing the store', async () => {
    const raw = createMemoryStateStore()
    await raw.set('k', 1)
    await raw.putRecords('set', { a: { n: 1 } })
    const cursor = await raw.append('log', { e: 1 })
    const view = readOnlyView(raw)
    expect(await view.get('k')).toBe(1)
    expect(await view.getAllRecords('set')).toEqual({ a: { n: 1 } })
    expect(await view.getRecords('set', ['a'])).toEqual({ a: { n: 1 } })
    expect(await view.readAfter('log', '0')).toEqual([{ cursor, entry: { e: 1 } }])
    expect(await view.lastCursor('log')).toBe(cursor)
    expect(await view.firstCursor('log')).toBe(cursor)
    const calls: Array<[string, () => unknown]> = [
      ['set', () => view.set('k', 2)],
      ['delete', () => view.delete('k')],
      ['setIfAbsent', () => view.setIfAbsent('new', 1)],
      ['putRecords', () => view.putRecords('set', { b: 1 })],
      ['deleteRecords', () => view.deleteRecords('set', ['a'])],
      ['append', () => view.append('log', { e: 2 })],
      ['claimLease', () => view.claimLease('l', 'me', 1000)],
      ['renewLease', () => view.renewLease('l', 'me', 1000)],
      ['releaseLease', () => view.releaseLease('l', 'me')],
      ['claimFenced', () => view.claimFenced('f', 'me', 1000)],
      ['writeFenced', () => view.writeFenced('f', 1, {}, 1000)],
      ['releaseFenced', () => view.releaseFenced('f', 1)],
    ]
    expect(calls.map(([name]) => name).sort()).toEqual([...WRITE_METHODS].sort())
    for (const [name, call] of calls) expect(call, name).toThrow(/read-only/)
    expect(await raw.get('k')).toBe(1)
    expect(await raw.getAllRecords('set')).toEqual({ a: { n: 1 } })
    expect(await raw.get('new')).toBeUndefined()
    expect((await raw.readAfter('log', '0')).length).toBe(1)
  })
})

describe('hub sync from the bridges (#2072)', () => {
  it('serves the union of its own registry and every connected machine registry, in the registry spelling', async () => {
    const { hub } = await startHub()
    expect(await status(hub, '/api/repos/beta/thing/issues')).toBe(404)
    expect(await status(hub, '/api/repos/gamma/x/issues')).toBe(404)

    startAgent(hub, 'machine-a', { registry: () => ['acme/app', BETA_FIRST] })
    await until(() => status(hub, '/api/repos/beta/thing/issues'), (code) => code === 200)
    const second = startAgent(hub, 'machine-b', { registry: () => [BETA_SECOND, 'gamma/x'] })
    await until(() => status(hub, '/api/repos/gamma/x/issues'), (code) => code === 200)

    // The hub's spelling `Acme/App` and the first machine's `beta/thing` win; rows read the mirror under those names.
    const repos = new Set((await rowsOf(hub)).map((row) => row.repo))
    expect([...repos].sort()).toEqual([HUB_REPO, BETA_FIRST])

    // A machine that disconnects keeps its repos in the allowlist while its threads stay stale; the forget sweep drops them (tested below).
    second.stop()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(await status(hub, '/api/repos/gamma/x/issues')).toBe(200)
    expect(await status(hub, '/api/repos/beta/thing/issues')).toBe(200)
  })

  it('omits the rows of a repo listed in the shared repos:disabled pref (case-insensitive) and follows a pref change without a restart (#2100)', async () => {
    // The values the bridge's setRepoEnabled writes (src/state/shared-prefs.ts), in the `{ value }` record shape of its prefs set.
    const off = nextDisabledValue(undefined, HUB_REPO, false)
    const on = nextDisabledValue(off, HUB_REPO, true)
    const { hub, raw, writes } = await startHub(async (store) => {
      await store.putRecords('prefs', { 'repos:disabled': { value: off } })
    })
    expect(await rowsOf(hub)).toEqual([])

    await raw.putRecords('prefs', { 'repos:disabled': { value: on } })
    const back = await until(() => rowsOf(hub), (rows) => rows.length > 0)
    expect(new Set(back.map((row) => row.repo))).toEqual(new Set([HUB_REPO]))

    await raw.putRecords('prefs', { 'repos:disabled': { value: off } })
    await until(() => rowsOf(hub), (rows) => rows.length === 0)
    expect(writes.filter((write) => write.includes('prefs'))).toHaveLength(0)
  })

  it('reads a launch of the bridges shared ledger and one an agent reports from picker.db, and each changes the rows as deriveRows does on the same ledger', async () => {
    const reportedLaunch = { threadId: 'thr-local', subjectKey: `story:${HUB_REPO}#8`, kind: 'start', commandId: 'cmd-local', attempts: 1, branch: 'story/8', createdAt: '2026-11-05T11:00:00.000Z', attemptedAt: '2026-11-05T11:00:00.000Z', sentAt: null, step: 'worktree', errorCode: 'worktree', errorText: 'no space left', dismissedAt: null } satisfies LaunchRecord
    const sharedLaunch = { threadId: 'thr-foreign', subjectKey: `story:${HUB_REPO}#7`, kind: 'start', createdAt: '2026-11-05T11:30:00.000Z', attempts: 1, attemptedAt: '2026-11-05T11:30:00.000Z', errorCode: 'internal', errorText: 'boom', dismissedAt: null, owner: 'mars' }
    const bridgeBefore = { launch: { [`story:${HUB_REPO}#7`]: sharedLaunch } }
    const { hub, raw, writes } = await startHub(async (store) => {
      await store.putRecords('launch', bridgeBefore.launch)
    })

    // What the bridge's ledger snapshot holds for these two launches: the local one as read from picker.db, the other bridge's as a `foreign` record with no command, branch or args.
    const ledger: LedgerSnapshot = {
      launches: [reportedLaunch],
      adopted: {},
      snoozes: [],
      automation: [],
      foreign: [{ threadId: 'thr-foreign', subjectKey: sharedLaunch.subjectKey, kind: 'start', createdAt: sharedLaunch.createdAt, attempts: 1, attemptedAt: sharedLaunch.attemptedAt, errorCode: 'internal', errorText: 'boom', dismissedAt: null, commandId: null, branch: null, sentAt: null, step: 'worktree' }],
    }
    const NOW = new Date()
    const direct = (withLedger: LedgerSnapshot, repo: string): Row[] => {
      const graph = graphFromMirror(metaOf(repo), STORIES)
      const work = workFromMirror(metaOf(repo), []).work
      const { prs, envs } = prSnapshotsFromWorkGraph(workGraphOf([graph], [work]))
      const github = { issues: issueFactsFromGraph(graph, { now: NOW }), prs, envs, problem: null }
      return JSON.parse(JSON.stringify(deriveRows({ github, t3: { threads: [], problem: null }, ledger: withLedger, policy: { repos: {} } }, NOW).rows.filter((row) => !row.hidden))) as Row[]
    }
    const empty: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation: [] }
    const normal = (rows: Row[]): string => JSON.stringify(rows.filter((row) => row.repo === HUB_REPO).map((row) => [row.key, row.state, row.presentation.section]).sort())

    const agent = startAgent(hub, 'machine-a', { registry: () => [HUB_REPO], ledger: () => ({ launches: [reportedLaunch], adopted: {}, snoozes: [], automation: [] }) })
    void agent
    const expected = normal(direct(ledger, HUB_REPO))
    // The launches matter: without them the rows are different.
    expect(expected).not.toBe(normal(direct(empty, HUB_REPO)))
    expect(expected).not.toBe(normal(direct({ ...ledger, foreign: [] }, HUB_REPO)))
    expect(expected).not.toBe(normal(direct({ ...ledger, launches: [] }, HUB_REPO)))
    await until(async () => normal(await rowsOf(hub)), (actual) => actual === expected)

    // The hub wrote under hub: only, and left the bridge's key as it found it. STL-12: the row log (`rowlog-*` sets and `rowlog:` streams) is the one shared-store write a hub without --allow-commands makes.
    expect(writes.length).toBeGreaterThan(0)
    expect(writes.filter((w) => !w.split(' ')[1]?.startsWith('hub:') && !w.split(' ')[1]?.startsWith('rowlog'))).toEqual([])
    expect(await raw.getAllRecords('launch')).toEqual(bridgeBefore.launch)
  })

  it('reads a bridge launch made after the hub started', async () => {
    const { hub, raw } = await startHub()
    const before = await rowsOf(hub)
    await raw.putRecords('launch', { [`story:${HUB_REPO}#7`]: { threadId: 'thr-late', subjectKey: `story:${HUB_REPO}#7`, kind: 'start', createdAt: '2026-11-05T11:30:00.000Z', attempts: 1, attemptedAt: '2026-11-05T11:30:00.000Z', errorCode: 'internal', errorText: 'boom', dismissedAt: null, owner: 'mars' } })
    const after = await until(() => rowsOf(hub), (rows) => JSON.stringify(rows) !== JSON.stringify(before))
    expect(after.find((row) => row.key === `story:${HUB_REPO}#7`)?.state).not.toEqual(before.find((row) => row.key === `story:${HUB_REPO}#7`)?.state)
  })
})

describe('a machine that disconnects keeps its reports while its threads stay stale (#2072)', () => {
  const launch = { threadId: 'thr-local', subjectKey: `story:${HUB_REPO}#8`, kind: 'start', commandId: 'cmd-local', attempts: 1, branch: 'story/8', createdAt: '2026-11-05T11:00:00.000Z', attemptedAt: '2026-11-05T11:00:00.000Z', sentAt: null, step: 'worktree', errorCode: 'worktree', errorText: 'no space left', dismissedAt: null } satisfies LaunchRecord
  const report = { launches: [launch], adopted: {}, snoozes: [], automation: [] }

  async function startLinked(clock: { at: number }) {
    const store = createMemoryThreadStore()
    const link: AgentLink = createAgentLink({ store, timeoutMs: 1000, log: () => undefined, newId: () => 'req', now: () => clock.at, forgetAfterMs: 1000 })
    const app = createHubApp({ token: TOKEN, version: 'test', link })
    const { server, port } = await listenHub(app)
    cleanups.push(async () => {
      link.close()
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })
    })
    return { link, store, hub: { port } as RunningHub }
  }
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 150))

  it('keeps the repos and the launches through a disconnect and a reconnect, and drops both with the threads at the forget time', async () => {
    const clock = { at: 1_000_000 }
    const { link, store, hub } = await startLinked(clock)
    const registry = ['Acme/App', 'beta/thing']
    const first = startAgent(hub, 'machine-a', { registry: () => registry, ledger: () => report })
    await until(async () => link.reported(), (r) => r.length === 1 && r[0]?.ledger !== undefined)
    const version = link.reportedVersion()
    const ledger = createHubLedger({ reported: () => link.reported(), reportedVersion: () => link.reportedVersion(), warn: () => undefined })
    const before = JSON.stringify(ledger.ledger())

    first.stop()
    await settle()
    expect(link.reported().map((m) => [m.machineId, m.registry, m.ledger?.launches.length])).toEqual([['machine-a', registry, 1]])
    expect(JSON.stringify(ledger.ledger())).toBe(before)
    expect(link.reportedVersion()).toBe(version)

    startAgent(hub, 'machine-a', { registry: () => registry, ledger: () => report })
    await settle()
    expect(JSON.stringify(ledger.ledger())).toBe(before)
    expect(link.reportedVersion()).toBe(version)

    // Disconnected for good: the first sweep sees the disconnect time, the later one drops the machine's threads and its reports together.
    // The second agent is still connected, so stop it first. #2884: `sweep()` skips the machine until the hub's 'close' handler writes that time.
    cleanups.pop()?.()
    await until(async () => (await store.meta('machine-a'))?.disconnectedAt, (at) => at === clock.at)
    await link.sweep()
    clock.at += 5000
    await link.sweep()
    expect(link.reported()).toEqual([])
    expect(link.reportedVersion()).toBeGreaterThan(version)
  })

  it('keeps the last good ledger when a registry message carries none, and the last registry when it carries none', async () => {
    const { link, hub } = await startLinked({ at: 1 })
    let ledger: typeof report | undefined = report
    let repos: string[] | undefined
    const agent = startAgent(hub, 'machine-a', { registry: () => { if (repos === undefined) throw new Error('registry unreadable'); return repos }, ledger: () => ledger })
    repos = ['Acme/App']
    await agent.sync()
    await until(async () => link.reported(), (r) => r[0]?.registry.length === 1 && r[0]?.ledger !== undefined)

    // picker.db fails to read this time (local-sync returns undefined): the hub keeps the ledger it holds.
    ledger = undefined
    await agent.sync()
    await settle()
    expect(link.reported().map((m) => [m.registry, m.ledger?.launches.length])).toEqual([[['Acme/App'], 1]])

    // The next good read replaces it.
    ledger = { launches: [], adopted: {}, snoozes: [], automation: [] }
    await agent.sync()
    await until(async () => link.reported(), (r) => r[0]?.ledger?.launches.length === 0)
  })
})

describe('createHubLedger reads the shared sets only when their version counter moved (#2072)', () => {
  function counted(versions: Record<string, number | undefined>) {
    const raw = createMemoryStateStore()
    const reads: string[] = []
    const store: StateStore = new Proxy(raw, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop)
        if (prop === 'get') return async (key: string) => (key.startsWith('recordver:') ? versions[key.slice('recordver:'.length)] : target.get(key))
        if (prop === 'getAllRecords') return (set: string) => { reads.push(set); return target.getAllRecords(set) }
        return value
      },
    })
    return { raw, store, reads }
  }
  const make = (store: StateStore) => createHubLedger({ shared: store, reported: () => [], reportedVersion: () => 0, warn: () => undefined })

  it('skips the read while every counter is unchanged, and reads again when one moves', async () => {
    const versions: Record<string, number | undefined> = { launch: 1, snooze: 1, automation: 1, 'thread-records': 1, 'start-queue': 1, prefs: 1, adopted: 1, 'autostart-launch': 1, 'thread-launch': 1 }
    const { store, reads } = counted(versions)
    const ledger = make(store)
    await ledger.refresh()
    expect(reads).toHaveLength(9)
    await ledger.refresh()
    expect(reads).toHaveLength(9)
    versions.launch = 2
    await ledger.refresh()
    // #2089: only the set whose counter moved is read and parsed again.
    expect(reads.slice(9)).toEqual(['launch'])
  })

  it('a changed set moves the version and an unchanged one does not (#2089)', async () => {
    const versions: Record<string, number | undefined> = { launch: 1, snooze: 1, automation: 1, 'thread-records': 1, 'start-queue': 1, prefs: 1, adopted: 1, 'autostart-launch': 1, 'thread-launch': 1 }
    const { raw, store, reads } = counted(versions)
    const ledger = make(store)
    await ledger.refresh()
    const before = ledger.version()
    await raw.putRecords('thread-records', { t: { login: 'amy', threadId: 't1', subject: 'a/b#1' } })
    versions['thread-records'] = 2
    await ledger.refresh()
    expect(reads.slice(9)).toEqual(['thread-records'])
    expect(ledger.version()).not.toBe(before)
    expect(ledger.threadRecordsFor('a/b#1')).toEqual([{ login: 'amy', threadId: 't1' }])
    const after = ledger.version()
    versions['thread-records'] = 3
    await ledger.refresh()
    expect(ledger.version()).toBe(after)
  })

  it('re-reads exactly the set whose counter moved, for each set in turn (#2089)', async () => {
    const sets = ['launch', 'snooze', 'automation', 'thread-records', 'start-queue', 'prefs', 'adopted', 'autostart-launch', 'thread-launch']
    for (const moved of sets) {
      const versions: Record<string, number | undefined> = Object.fromEntries(sets.map((set) => [set, 1]))
      const { store, reads } = counted(versions)
      const ledger = make(store)
      await ledger.refresh()
      versions[moved] = 2
      await ledger.refresh()
      expect(reads.slice(9)).toEqual([moved])
    }
  })

  it('a part keeps its value when another set moves, and takes the new one when its own moves (#2089)', async () => {
    const versions: Record<string, number | undefined> = { launch: 1, snooze: 1, automation: 1, 'thread-records': 1, 'start-queue': 1, prefs: 1, adopted: 1, 'autostart-launch': 1, 'thread-launch': 1 }
    const { raw, store } = counted(versions)
    await raw.putRecords('thread-records', { t: { login: 'amy', threadId: 't1', subject: 's' } })
    const ledger = make(store)
    await ledger.refresh()
    await raw.putRecords('thread-records', { u: { login: 'bo', threadId: 't2', subject: 's' } })
    versions.snooze = 2
    await ledger.refresh()
    expect(ledger.threadRecordsFor('s')).toHaveLength(1)
    versions['thread-records'] = 2
    await ledger.refresh()
    expect(ledger.threadRecordsFor('s')).toHaveLength(2)
  })

  it('reads every time from a store with no counter (the memory store)', async () => {
    const { store, reads } = counted({})
    const ledger = make(store)
    await ledger.refresh()
    await ledger.refresh()
    expect(reads).toHaveLength(18)
  })
})
