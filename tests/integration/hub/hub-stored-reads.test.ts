// #2634 (reqts/hub-event-derive.md, "Migration"): with a hub store the hub reads agent-reported threads and the `launch` and `automation` ledger records from its
// SQLite store. Each test puts the data in SQLite alone and leaves the shared state store (Redis in production) empty of it, so a read that still reaches the state store finds nothing.
// A real in-memory SQLite store and a memory state store; no test spawns `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { createHubLedger, readOnlyView } from '../../../packages/hub/src/ledger-sync.ts'
import { createHubThreadStore } from '../../../packages/hub/src/hub-thread-store.ts'
import { createStateThreadStore } from '../../../packages/hub/src/thread-store.ts'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import { linkThread } from '../../helpers/link-threads.ts'

const TOKEN = 'test-token'
const REPO = 'Acme/App'
const KEY7 = 'story:Acme/App#7'
const FAILED_LAUNCH = { threadId: 'thr-failed', subjectKey: KEY7, kind: 'start', createdAt: '2026-11-05T10:00:00.000Z', attempts: 1, attemptedAt: '2026-11-05T10:00:00.000Z', errorCode: 't3-rejected', errorText: 'T3 said no', dismissedAt: null, owner: 'beta' }
const NUDGE = { threadId: 'story-acme-app-7-abc', rule: 'nudge', key: 'm-1', value: null, at: '2026-11-06T12:00:00.000Z', status: 'sent', commandId: 'cmd-1' }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const auth = { Authorization: `Bearer ${TOKEN}` }

async function mirroredStateStore(): Promise<StateStore> {
  const raw = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') })
  await mirror.saveIssues(REPO, [], [], [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  return raw
}

describe('the hub reads threads from SQLite', () => {
  const threadsOver = async (): Promise<Array<{ threadId: string; machineId: string }>> => {
    const raw = await mirroredStateStore()
    // Machine m1 is known to the state store (its boot, seq and stale flag) and holds no thread there; SQLite holds thr-9 for it.
    await createStateThreadStore(withKeyPrefix(raw, 'hub:')).replace('m1', { bootId: 'boot-1', lastSeq: 1, stale: false, threads: [] })
    // The hub closes this store when it stops.
    const hubStore = openHubStore({ path: ':memory:' })
    hubStore.upsert('threads', [{ machine: 'm1', threadId: 'thr-9', data: linkThread(9) }])
    const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, hubStore })
    cleanups.push(() => hub.stop())
    const res = await fetch(`${hub.url}/api/threads`, { headers: auth })
    expect(res.status).toBe(200)
    return ((await res.json()) as { data: Array<{ threadId: string; machineId: string }> }).data
  }

  it('lists a thread that only SQLite holds, under the machine the state store knows', async () => {
    expect(await threadsOver()).toMatchObject([{ threadId: 'thr-9', machineId: 'm1' }])
  })

  it('finds a thread by id across machines, and marks it stale when its machine is', async () => {
    const state = createMemoryStateStore()
    const hubStore = openHubStore({ path: ':memory:' })
    cleanups.push(() => hubStore.close())
    const base = createStateThreadStore(state)
    await base.replace('m1', { bootId: 'b', lastSeq: 1, stale: true, threads: [] })
    await base.replace('m2', { bootId: 'b', lastSeq: 1, stale: false, threads: [] })
    hubStore.upsert('threads', [{ machine: 'm1', threadId: 'thr-1', data: linkThread(1) }, { machine: 'm2', threadId: 'thr-1', data: linkThread(1) }])
    const store = createHubThreadStore(state, hubStore, () => undefined)
    const found = await store.findAll('thr-1')
    expect(found.map((t) => [t.machineId, t.stale]).sort()).toEqual([['m1', true], ['m2', false]])
    expect((await store.all()).map((t) => t.machineId).sort()).toEqual(['m1', 'm2'])
    expect((await store.machine('m2'))?.threads.map((t) => t.threadId)).toEqual(['thr-1'])
  })
})

describe('the hub ledger reads launch and automation records from SQLite', () => {
  const ledgerOver = async (stored: HubStore | undefined) => {
    const state = createMemoryStateStore()
    const warnings: string[] = []
    const ledger = createHubLedger({ shared: readOnlyView(state), reported: () => [], reportedVersion: () => 0, warn: (line) => warnings.push(line), ...(stored === undefined ? {} : { stored }) })
    await ledger.refresh()
    return { ledger, warnings, state }
  }
  const seeded = (): HubStore => {
    const hubStore = openHubStore({ path: ':memory:' })
    cleanups.push(() => hubStore.close())
    hubStore.upsert('ledger', [
      { id: `launch:${KEY7}`, threadId: FAILED_LAUNCH.threadId, subject: KEY7, rule: 'launch', status: 'failed', data: FAILED_LAUNCH },
      { id: 'automation:cmd-1', threadId: NUDGE.threadId, subject: KEY7, rule: 'nudge', status: 'sent', data: NUDGE },
    ])
    return hubStore
  }

  it('merges a launch and an automation record that only SQLite holds', async () => {
    const { ledger } = await ledgerOver(seeded())
    const merged = ledger.ledger()
    expect(merged.foreign?.map((l) => l.threadId)).toEqual(['thr-failed'])
    expect(merged.automation.map((r) => r.commandId)).toEqual(['cmd-1'])
  })

  it('reads nothing from SQLite when the hub has no hub store', async () => {
    seeded()
    const { ledger } = await ledgerOver(undefined)
    expect(ledger.ledger().foreign ?? []).toEqual([])
    expect(ledger.ledger().automation).toEqual([])
  })

  it('reads a record SQLite gained after the first read, with no counter to say so', async () => {
    const hubStore = seeded()
    const { ledger } = await ledgerOver(hubStore)
    const first = ledger.version()
    hubStore.upsert('ledger', [{ id: 'automation:cmd-2', threadId: NUDGE.threadId, subject: KEY7, rule: 'nudge', status: 'sent', data: { ...NUDGE, commandId: 'cmd-2', key: 'm-2' } }])
    await ledger.refresh()
    expect(ledger.ledger().automation.map((r) => r.commandId).sort()).toEqual(['cmd-1', 'cmd-2'])
    expect(ledger.version()).not.toBe(first)
  })

  it('skips a SQLite record that does not parse and warns', async () => {
    const hubStore = seeded()
    hubStore.upsert('ledger', [{ id: 'launch:story:Acme/App#8', threadId: 'x', subject: 'story:Acme/App#8', rule: 'launch', status: 'launched', data: { nonsense: true } }])
    const { ledger, warnings } = await ledgerOver(hubStore)
    expect(ledger.ledger().foreign?.map((l) => l.threadId)).toEqual(['thr-failed'])
    expect(warnings.some((w) => w.includes('launch') && w.includes('story:Acme/App#8'))).toBe(true)
  })
})

const issue = (number: number): MirrorIssue => ({
  number,
  title: `Story ${number}`,
  state: 'open',
  stateReason: null,
  body: `## Done when\n- [ ] it works (${number})\n`,
  url: `https://github.com/acme/app/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }],
  comments: [],
})

describe('a hub booted over a state store that holds none of the data (#2634)', () => {
  it('serves the story row, the thread and the launch from SQLite alone', async () => {
    // SQLite holds issue 7, thread thr-9 of machine m1 and one failed launch. The state store (Redis in production) holds only m1's boot record: no mirror, no thread, no ledger record.
    const hubStore = openHubStore({ path: ':memory:' })
    const mirror = createHubMirrorStore(hubStore, () => undefined)
    await mirror.saveIssues(REPO, [issue(7)], [7], [])
    await mirror.savePrs(REPO, [], [], [])
    await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    hubStore.upsert('threads', [{ machine: 'm1', threadId: 'thr-9', data: linkThread(9) }])
    hubStore.upsert('ledger', [{ id: `launch:${KEY7}`, threadId: FAILED_LAUNCH.threadId, subject: KEY7, rule: 'launch', status: 'failed', data: FAILED_LAUNCH }])
    const raw = createMemoryStateStore()
    await createStateThreadStore(withKeyPrefix(raw, 'hub:')).replace('m1', { bootId: 'boot-1', lastSeq: 1, stale: false, threads: [] })

    const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, hubStore, incrementalDerive: true })
    cleanups.push(() => hub.stop())

    const threads = (await (await fetch(`${hub.url}/api/threads`, { headers: auth })).json()) as { data: Array<{ threadId: string }> }
    expect(threads.data.map((t) => t.threadId)).toEqual(['thr-9'])
    const rows = (await (await fetch(`${hub.url}/api/rows?$limit=100`, { headers: auth })).json()) as { data: Array<{ key: string; actions?: unknown }> }
    expect(rows.data.map((row) => row.key)).toContain(KEY7)
    // The launch record read from SQLite reaches the ledger the rows derive from.
    expect(JSON.stringify(rows.data.find((row) => row.key === KEY7))).toContain('Start failed: t3-rejected')
  })
})
