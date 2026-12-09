// #2584 phase P3, docketship#5579: the hub's agent-reported threads and its ledger records (launches, automation records) are written to the SQLite hub store and to no other store. Threads
// arrive over a real agent-link WebSocket, ledger writes go through the hub's own verbs and writers, and the store is a real in-memory SQLite database. No test spawns `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { createAutomationWriter, writableAutomationStore } from '../../../packages/hub/src/ledger-sync.ts'
import { createHubLedgerStore } from '../../../packages/hub/src/hub-ledger-store.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { heldStateStore } from '../../helpers/held-state-store.ts'
import { linkThread } from '../../helpers/link-threads.ts'

const TOKEN = 'test-token'
const REPO = 'Acme/App'
const KEY7 = 'story:Acme/App#7'
const THREAD_KEY = 'm1/thr-1'
const AT = '2026-11-06T12:00:00.000Z'
const FAILED_LAUNCH = { threadId: 'thr-failed', subjectKey: KEY7, kind: 'start', createdAt: '2026-11-05T10:00:00.000Z', attempts: 1, attemptedAt: '2026-11-05T10:00:00.000Z', errorCode: 't3-rejected', errorText: 'T3 said no', dismissedAt: null, owner: 'beta' }
const LEDGER_KEY = `launch:${KEY7}`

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

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const until = async <T>(read: () => Promise<T> | T, done: (value: T) => boolean): Promise<T> => {
  const deadline = Date.now() + 5000
  for (;;) {
    const value = await read()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`condition not met; last value ${JSON.stringify(value).slice(0, 400)}`)
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

const seqsOf = (store: HubStore, kind: 'threads' | 'ledger'): Record<string, { seq: number; deleted: boolean }> =>
  Object.fromEntries(store.changedSince(kind, 0, 1000).items.map((item) => [item.key, { seq: item.seq, deleted: item.deleted }]))

interface Rig {
  hub: RunningHub
  raw: StateStore
  hubStore: HubStore
  logs: string[]
}

/** A real hub over a memory store and a real SQLite store. `seed` writes before the hub starts, through the hub's ledger store (`createHubLedgerStore`), the only path that puts a launch or automation record in SQLite (#3899). */
async function rig(seed?: (ledger: StateStore) => Promise<void>): Promise<Rig> {
  const raw = createMemoryStateStore()
  const hubStore = openHubStore({ path: ':memory:' })
  const logs: string[] = []
  const mirror = createHubMirrorStore(hubStore, (line) => logs.push(line))
  await mirror.saveIssues(REPO, [issue(7)], [7], [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  await seed?.(createHubLedgerStore(raw, hubStore, (line) => logs.push(line)))
  const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: (line) => logs.push(line), ledgerPollMs: 20, allowCommands: true, hubStore })
  cleanups.push(() => hub.stop())
  return { hub, raw, hubStore, logs }
}

interface Agent {
  send(message: Record<string, unknown>): void
}
/** A hand-driven agent: connects with the bearer header and says hello for machine `m1`. */
async function agent(hub: RunningHub): Promise<Agent> {
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  cleanups.push(() => ws.terminate())
  await new Promise((resolve) => ws.once('open', resolve))
  const send = (message: Record<string, unknown>): void => ws.send(JSON.stringify(message))
  send({ v: 1, kind: 'hello', machineId: 'm1', agentVersion: '0', t3EnvironmentId: null, bootId: 'boot-1', lastSeq: 0 })
  return { send }
}
const snapshot = (seq: number, threads: unknown[]) => ({ v: 1, kind: 'snapshot', seq, reason: 'connect', threads })
const changes = (seq: number, threads: unknown[], removedThreadIds: string[] = []) => ({ v: 1, kind: 'changes', seq, threads, removedThreadIds })

describe('agent-reported threads reach SQLite', () => {
  it('writes a snapshot, takes no new seq for a repeat, a new seq for a change, and a tombstone for a removal', async () => {
    const { hub, hubStore } = await rig()
    const a = await agent(hub)
    a.send(snapshot(1, [linkThread(1), linkThread(2)]))
    await until(() => hubStore.listMachine('m1').length, (n) => n === 2)
    expect(hubStore.listMachine('m1').map((row) => row.threadId)).toEqual(['thr-1', 'thr-2'])
    expect(hubStore.listMachine('m1')[0]?.data).toEqual(linkThread(1))
    const first = seqsOf(hubStore, 'threads')

    // The same thread reported again in the next batch: the stored data is equal, so the seq stays.
    a.send(changes(2, [linkThread(1)]))
    // A changed thread in a later batch takes a new seq; the batch after it is the barrier that shows the repeat was applied.
    a.send(changes(3, [linkThread(2, 1)]))
    await until(() => seqsOf(hubStore, 'threads')[`m1/thr-2`]?.seq, (seq) => seq !== undefined && seq > (first['m1/thr-2']?.seq ?? 0))
    const second = seqsOf(hubStore, 'threads')
    expect(second[THREAD_KEY]).toEqual(first[THREAD_KEY])
    expect((second['m1/thr-2']?.seq ?? 0) > (first['m1/thr-2']?.seq ?? 0)).toBe(true)

    a.send(changes(4, [], ['thr-1']))
    await until(() => hubStore.listMachine('m1').length, (n) => n === 1)
    expect(seqsOf(hubStore, 'threads')[THREAD_KEY]?.deleted).toBe(true)
    expect(hubStore.listMachine('m1').map((row) => row.threadId)).toEqual(['thr-2'])
  })

  it('removes the threads a replacing snapshot no longer holds', async () => {
    const { hub, hubStore } = await rig()
    const a = await agent(hub)
    a.send(snapshot(1, [linkThread(1), linkThread(2)]))
    await until(() => hubStore.listMachine('m1').length, (n) => n === 2)
    a.send({ ...snapshot(2, [linkThread(2)]), reason: 'resume-gap' })
    await until(() => hubStore.listMachine('m1').length, (n) => n === 1)
    expect(hubStore.listMachine('m1').map((row) => row.threadId)).toEqual(['thr-2'])
  })
})

describe('a hub stop waits for the agent writes in flight (#2706)', () => {
  it('lands a held agent change in SQLite before the hub store closes, and logs no failed write', async () => {
    const raw = createMemoryStateStore()
    const held = heldStateStore(raw, (call, name) => call === 'putRecords' && name === 'hub:hub:machines')
    const hubStore = openHubStore({ path: ':memory:' })
    cleanups.push(() => hubStore.close())
    // The hub closes this store last; the test keeps the database open and keeps what it held at the close.
    let atClose: unknown[] | null = null
    const closing: HubStore = { ...hubStore, close: () => void (atClose = hubStore.listMachine('m1').map((row) => row.data)) }
    const logs: string[] = []
    const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: held.store, repos: () => [REPO], log: (line) => logs.push(line), ledgerPollMs: 20, hubStore: closing })
    cleanups.push(() => hub.stop())
    const a = await agent(hub)
    a.send(snapshot(1, [linkThread(1), linkThread(2)]))
    await until(() => hubStore.listMachine('m1').length, (n) => n === 2)

    held.arm()
    a.send(changes(2, [linkThread(1, 1)]))
    // The change's threads are in SQLite; its machine record write is held, so the write has not resolved.
    await until(() => held.waiting(), (n) => n === 1)
    const stopping = hub.stop()
    await new Promise((resolve) => setTimeout(resolve, 50))
    held.open()
    await stopping

    expect(atClose).toContainEqual(linkThread(1, 1))
    expect(logs.filter((line) => line.includes('write failed'))).toEqual([])
  })
})

describe('ledger records reach SQLite', () => {
  it('stores a launch written through the hub ledger writer with its columns and a launched edge, then a dismiss takes a new seq and a new status', async () => {
    const { hub, raw, hubStore } = await rig(async (store) => void (await store.putRecords('launch', { [KEY7]: FAILED_LAUNCH })))
    const [seeded] = hubStore.listLedger('launch:')
    expect(seeded).toEqual({ id: LEDGER_KEY, data: FAILED_LAUNCH })
    const edgesFrom = hubStore.dependents([LEDGER_KEY], ['launched'])
    expect(edgesFrom).toEqual(['acme/app#7'])
    const before = seqsOf(hubStore, 'ledger')[LEDGER_KEY]?.seq ?? 0

    const res = await fetch(`${hub.url}/api/rows/${encodeURIComponent(KEY7)}:dismiss`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(200)
    const after = await until(() => seqsOf(hubStore, 'ledger')[LEDGER_KEY]?.seq ?? 0, (seq) => seq > before)
    expect(after).toBeGreaterThan(before)
    const stored = hubStore.listLedger('launch:')[0]?.data as { dismissedAt: string | null }
    expect(stored.dismissedAt).not.toBeNull()
    // The state store holds no copy of the record.
    expect(await raw.getRecords('launch', [KEY7])).toEqual({})
  })
})

describe('the automation writer writes through the ledger store', () => {
  const writerOver = (raw: StateStore, hubStore: HubStore, log: string[] = []) =>
    createAutomationWriter(writableAutomationStore(createHubLedgerStore(raw, hubStore, (line) => log.push(line))))
  const pending = { threadId: 'story-acme-app-7-abc', rule: 'nudge' as const, key: 'm-1', value: null, at: AT, status: 'pending' as const }

  it('stores a record with its thread, rule and status; a repeat takes no seq; pending to dropped takes one; the state store holds none', async () => {
    const raw = createMemoryStateStore()
    const hubStore = openHubStore({ path: ':memory:' })
    const writer = writerOver(raw, hubStore)
    await writer.record('cmd-1', pending)
    const row = hubStore.listLedger('automation:')
    expect(row).toEqual([{ id: 'automation:cmd-1', data: { ...pending, commandId: 'cmd-1' } }])
    const first = seqsOf(hubStore, 'ledger')['automation:cmd-1']?.seq ?? 0
    expect(first).toBeGreaterThan(0)

    await writer.record('cmd-1', pending)
    expect(seqsOf(hubStore, 'ledger')['automation:cmd-1']?.seq).toBe(first)

    await writer.mark('cmd-1', 'dropped')
    const dropped = seqsOf(hubStore, 'ledger')['automation:cmd-1']?.seq ?? 0
    expect(dropped).toBeGreaterThan(first)
    expect((hubStore.listLedger('automation:')[0]?.data as { status: string }).status).toBe('dropped')
    expect(await raw.getAllRecords('automation')).toEqual({})
    hubStore.close()
  })

  it('throws when SQLite throws, and writes no state-store record', async () => {
    const raw = createMemoryStateStore()
    const hubStore = openHubStore({ path: ':memory:' })
    hubStore.close()
    await expect(writerOver(raw, hubStore).record('cmd-1', pending)).rejects.toThrow()
    expect(Object.keys(await raw.getAllRecords('automation'))).toEqual([])
  })
})
