// #2229: the hub serves the ledger and queue row actions (snooze, unsnooze, dismiss, bind, cancel, move-to-top) as verbs on `rows/{id}`, and the rows
// group's other bridge routes: `seen` (get and patch keyed by login), `bindings` (create) and the marker write (create on `rows/{id}/log`).
// Every write lands in the shared store through the bridge's own writers, so each test reads it back through a bridge-side reader of the same memory store:
// the ledger set readers below, the start-queue record helpers, `createSeenStore` and `createRowLog`. No test touches Redis, `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import { createRepoLock } from '../../../src/launch/repo-lock.js'
import { adoptedOf } from '../../../src/launch/shared-ledger.js'
import { putQueuedPress, queueKeysOf } from '../../../src/launch/shared-start-queue.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createFollowedRecords } from '../../../src/state/followed-records.js'
import { createSeenStore, SEEN_SET } from '../../../src/state/seen-store.js'
import { createRowLog } from '../../../packages/hub/src/rows/row-log.js'
import type { Row } from '../../../packages/hub/src/index.ts'
import { createStateThreadStore, mergeLedger, type SharedRead } from '../../../packages/hub/src/index.ts'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import type { StateStore } from '../../../src/state/state-store.js'
import { linkThread } from '../../helpers/link-threads.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const REPO = 'Acme/App'
const AT = '2026-11-06T12:00:00.000Z'
const FUTURE = '2030-01-01T00:00:00.000Z'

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
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
const KEY7 = 'story:Acme/App#7'
const KEY8 = 'story:Acme/App#8'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  hub: RunningHub
  raw: StateStore
  /** The bridge's side of the same store. */
  bridge: ReturnType<typeof bridgeOf>
}

/** What a bridge reads of the shared ledger sets: the store's `snooze`, `launch` and `adopted` records. */
function ledgerReadOf(raw: StateStore) {
  return {
    snoozes: async () => Object.values(await raw.getAllRecords('snooze')) as Array<{ subjectKey: string }>,
    launch: async (threadId: string) => (Object.values(await raw.getAllRecords('launch')) as Array<{ threadId: string; dismissedAt: string | null }>).find((l) => l.threadId === threadId),
    adopted: async () => adoptedOf(await raw.getAllRecords('adopted')),
  }
}

/** A bridge: its ledger readers, its seen store and its row log, all on `raw`. */
function bridgeOf(raw: StateStore) {
  const ledger = ledgerReadOf(raw)
  const seenRecords = createFollowedRecords({ store: raw, set: SEEN_SET, warn: () => undefined, waitMs: 20 })
  const seen = createSeenStore(seenRecords, () => AT)
  const log = createRowLog(raw, () => AT, 'alpha')
  return { ledger, seen, seenRecords, log }
}

async function rig(options: { repoLock?: { run<T>(repo: string, work: () => Promise<T>): Promise<T> }; allowCommands?: boolean; seed?: (raw: StateStore) => Promise<void>; threads?: boolean; now?: () => number } = {}): Promise<Rig> {
  const raw = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') })
  await mirror.saveIssues(REPO, [issue(7), issue(8)], [7, 8], [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, META)
  // An agent reports one thread the hub did not launch.
  if (options.threads !== false) await createStateThreadStore(withKeyPrefix(raw, 'hub:')).replace('m1', { bootId: 'b', lastSeq: 1, stale: false, threads: [linkThread(1)] })
  await options.seed?.(raw)
  const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, allowCommands: options.allowCommands ?? true, ...(options.now === undefined ? {} : { now: options.now }), viewer: () => ({ login: 'Example-Owner', role: 'maintainer' }), ...(options.repoLock === undefined ? {} : { rows: { repoLock: options.repoLock } }) })
  cleanups.push(() => hub.stop())
  const bridge = bridgeOf(raw)
  await bridge.seenRecords.start()
  cleanups.push(async () => {
    await bridge.seenRecords.stop()
  })
  return { hub, raw, bridge }
}

const post = (hub: RunningHub, path: string, body: unknown = {}) => fetch(`${hub.url}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body) })
const verb = (hub: RunningHub, key: string, name: string, body: unknown = {}) => post(hub, `/api/rows/${encodeURIComponent(key)}:${name}`, body)
const rowOf = async (hub: RunningHub, key: string): Promise<Row> => (await (await fetch(`${hub.url}/api/rows/${encodeURIComponent(key)}`, { headers: auth })).json()) as Row

const until = async <T>(read: () => Promise<T> | T, done: (value: T) => boolean): Promise<T> => {
  const deadline = Date.now() + 5000
  for (;;) {
    const value = await read()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`condition not met; last value ${JSON.stringify(value).slice(0, 400)}`)
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

describe('rows/{id}:snooze and :unsnooze (#2229)', () => {
  it('writes the shared snooze record with the row fingerprint, names it in ledger:changes, and a bridge reads it', async () => {
    const { hub, raw, bridge } = await rig()
    const res = await verb(hub, KEY7, 'snooze', { until: FUTURE })
    expect(res.status).toBe(200)
    const row = (await res.json()) as Row
    expect(row.key).toBe(KEY7)
    expect(row).toEqual(await rowOf(hub, KEY7))
    const stored = (await raw.getRecords('snooze', [KEY7]))[KEY7]
    expect(stored).toMatchObject({ subjectKey: KEY7, until: FUTURE })
    expect((stored as { fingerprint: string }).fingerprint).not.toBe('')
    expect((await raw.readAfter('ledger:changes', '0')).map((e) => e.entry)).toContainEqual({ set: 'snooze', id: KEY7 })
    const seen = await until(() => bridge.ledger.snoozes(), (snoozes) => snoozes.some((s) => s.subjectKey === KEY7))
    expect(seen.find((s) => s.subjectKey === KEY7)).toEqual(stored)
  })

  it('snoozes until the row changes when until is absent, and refuses a past or malformed until with 400', async () => {
    const { hub, raw } = await rig()
    expect((await verb(hub, KEY7, 'snooze')).status).toBe(200)
    expect(((await raw.getRecords('snooze', [KEY7]))[KEY7] as { until: unknown }).until).toBeNull()
    expect((await verb(hub, KEY8, 'snooze', { until: '2020-01-01T00:00:00.000Z' })).status).toBe(400)
    expect((await verb(hub, KEY8, 'snooze', { until: 'tomorrow' })).status).toBe(400)
    expect((await raw.getRecords('snooze', [KEY8]))[KEY8]).toBeUndefined()
  })

  it('answers 404 for a key with no row, and 400 for a malformed id', async () => {
    const { hub } = await rig()
    expect((await verb(hub, 'story:Acme/App#999', 'snooze', { until: FUTURE })).status).toBe(404)
    expect((await verb(hub, 'not-a-key', 'snooze', { until: FUTURE })).status).toBe(400)
  })

  it('unsnooze deletes the shared record, and a bridge no longer reads it', async () => {
    const { hub, raw, bridge } = await rig()
    await verb(hub, KEY7, 'snooze', { until: FUTURE })
    await until(() => bridge.ledger.snoozes(), (snoozes) => snoozes.length === 1)
    const res = await verb(hub, KEY7, 'unsnooze')
    expect(res.status).toBe(200)
    expect(((await res.json()) as Row).key).toBe(KEY7)
    expect((await raw.getRecords('snooze', [KEY7]))[KEY7]).toBeUndefined()
    await until(() => bridge.ledger.snoozes(), (snoozes) => snoozes.length === 0)
  })
})

describe('rows/{id}:dismiss (#2229)', () => {
  const failedLaunch = { threadId: 'thr-failed', subjectKey: KEY7, kind: 'start', createdAt: '2026-11-05T10:00:00.000Z', attempts: 1, attemptedAt: '2026-11-05T10:00:00.000Z', errorCode: 't3-rejected', errorText: 'T3 said no', dismissedAt: null, owner: 'beta' }

  it("dismisses the subject's failed launch in the shared launch set, and a bridge reads it dismissed", async () => {
    const { hub, raw, bridge } = await rig({ seed: async (store) => void (await store.putRecords('launch', { [KEY7]: failedLaunch })) })
    const res = await verb(hub, KEY7, 'dismiss')
    expect(res.status).toBe(200)
    expect(((await res.json()) as Row).key).toBe(KEY7)
    const stored = (await raw.getRecords('launch', [KEY7]))[KEY7] as { dismissedAt: string | null; threadId: string }
    expect(stored.threadId).toBe('thr-failed')
    expect(stored.dismissedAt).not.toBeNull()
    expect((await raw.readAfter('ledger:changes', '0')).map((e) => e.entry)).toContainEqual({ set: 'launch', id: KEY7 })
    await until(async () => (await bridge.ledger.launch('thr-failed'))?.dismissedAt, (at) => at !== undefined && at !== null)
  })

  it('answers 409 when the row has no failed launch to dismiss, and writes nothing', async () => {
    const { hub, raw } = await rig()
    expect((await verb(hub, KEY7, 'dismiss')).status).toBe(409)
    expect(await raw.getAllRecords('launch')).toEqual({})
  })
})

describe('rows/{id}:bind (#2229)', () => {
  it('binds a thread the agent link knows to a subject and the row shows it as the current thread', async () => {
    const { hub, raw, bridge } = await rig()
    const res = await verb(hub, KEY8, 'bind', { threadId: 'thr-1' })
    expect(res.status).toBe(200)
    const row = (await res.json()) as Row
    expect(row.key).toBe(KEY8)
    expect(row).toEqual(await rowOf(hub, KEY8))
    expect(JSON.stringify(row)).toContain('thr-1')
    // docketship#2229: the shared `adopted` set holds thread id to subject key, and a bridge reads it into its ledger snapshot next to its picker.db records.
    expect(await raw.getAllRecords('adopted')).toEqual({ 'thr-1': KEY8 })
    expect((await raw.readAfter('ledger:changes', '0')).map((e) => e.entry)).toContainEqual({ set: 'adopted', id: 'thr-1' })
    expect(await bridge.ledger.adopted()).toEqual({ 'thr-1': KEY8 })
  })

  it('repeats ok, answers 404 for an unknown thread and 409 for a thread bound to another subject', async () => {
    const { hub } = await rig()
    expect((await verb(hub, KEY8, 'bind', { threadId: 'thr-1' })).status).toBe(200)
    expect((await verb(hub, KEY8, 'bind', { threadId: 'thr-1' })).status).toBe(200)
    expect((await verb(hub, KEY7, 'bind', { threadId: 'thr-1' })).status).toBe(409)
    expect((await verb(hub, KEY7, 'bind', { threadId: 'thr-unknown' })).status).toBe(404)
    expect((await verb(hub, KEY7, 'bind', {})).status).toBe(400)
  })
})

describe('rows/{id}:cancel and :move-to-top (#2229)', () => {
  const press = { op: 'start' as const }
  const enqueued = async (raw: StateStore): Promise<void> => {
    await putQueuedPress(raw, KEY7, press, 'alpha', 1)
    await putQueuedPress(raw, KEY8, press, 'alpha', 2)
  }
  const queuedKeys = async (raw: StateStore) => queueKeysOf(await raw.getAllRecords('start-queue'))

  it('cancel deletes the queued press from the shared start-queue set', async () => {
    const { hub, raw } = await rig()
    await enqueued(raw)
    const res = await verb(hub, KEY7, 'cancel')
    expect(res.status).toBe(200)
    expect(((await res.json()) as Row).key).toBe(KEY7)
    expect(await queuedKeys(raw)).toEqual([KEY8])
  })

  it('cancel answers 409 for a row with no queued Start', async () => {
    const { hub } = await rig()
    expect((await verb(hub, KEY7, 'cancel')).status).toBe(409)
  })

  it('move-to-top stamps the press before the first waiting press, keeps its owner, and lists it first', async () => {
    const { hub, raw } = await rig()
    await enqueued(raw)
    expect(await queuedKeys(raw)).toEqual([KEY7, KEY8])
    const res = await verb(hub, KEY8, 'move-to-top')
    expect(res.status).toBe(200)
    const records = (await raw.getAllRecords('start-queue')) as Record<string, { owner: string; enqueuedAt: number }>
    expect(records[KEY8]?.owner).toBe('alpha')
    expect(records[KEY8]!.enqueuedAt).toBeLessThan(records[KEY7]!.enqueuedAt)
    expect((await queuedKeys(raw))[0]).toBe(KEY8)
  })

  it('move-to-top answers 409 for a row with no queued Start', async () => {
    const { hub } = await rig()
    expect((await verb(hub, KEY8, 'move-to-top')).status).toBe(409)
  })
})

describe('the ledger and queue verbs behind allowCommands (#2229)', () => {
  it('answers each of the six with 403 and writes nothing when the hub is read-only', async () => {
    const { hub, raw } = await rig({ allowCommands: false })
    for (const name of ['snooze', 'unsnooze', 'dismiss', 'bind', 'cancel', 'move-to-top']) {
      expect((await verb(hub, KEY7, name, { threadId: 'thr-1', until: FUTURE })).status, name).toBe(403)
    }
    expect(await raw.getAllRecords('snooze')).toEqual({})
    expect(await raw.getAllRecords('adopted')).toEqual({})
  })

  it('answers 401 without the bearer token', async () => {
    const { hub } = await rig()
    const res = await fetch(`${hub.url}/api/rows/${encodeURIComponent(KEY7)}:snooze`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(401)
  })
})

describe('seen: GET and PATCH /api/rows/seen/{login} (#2229)', () => {
  it('patches a viewer record the bridge seen store reads, and get returns what the bridge reads', async () => {
    const { hub, bridge } = await rig()
    const patch = await fetch(`${hub.url}/api/rows/seen/Example-Owner`, { method: 'PATCH', headers: auth, body: JSON.stringify({ kind: 'ack', entries: { [KEY7]: 'fp-1', [KEY8]: 'fp-2' } }) })
    expect(patch.status).toBe(200)
    // The record is keyed by the lowercase login, as the bridge's `seenViewer` keys it.
    await until(() => bridge.seen.read('example-owner').ack, (ack) => Object.keys(ack).length === 2)
    expect(await patch.json()).toEqual(bridge.seen.read('example-owner'))
    const got = await fetch(`${hub.url}/api/rows/seen/example-owner`, { headers: auth })
    expect(got.status).toBe(200)
    expect(await got.json()).toEqual(bridge.seen.read('example-owner'))
  })

  it('deletes an entry patched to null, and answers 400 for a body with no kind', async () => {
    const { hub, bridge } = await rig()
    const send = (body: unknown) => fetch(`${hub.url}/api/rows/seen/example-owner`, { method: 'PATCH', headers: auth, body: JSON.stringify(body) })
    await send({ kind: 'new-clicked', entries: { [KEY7]: 'x' } })
    await until(() => bridge.seen.read('example-owner')['new-clicked'], (entries) => KEY7 in entries)
    expect((await send({ kind: 'new-clicked', entries: { [KEY7]: null } })).status).toBe(200)
    await until(() => bridge.seen.read('example-owner')['new-clicked'], (entries) => !(KEY7 in entries))
    expect((await send({ entries: {} })).status).toBe(400)
  })

  it('refuses a patch with 403 when the hub is read-only', async () => {
    const { hub } = await rig({ allowCommands: false })
    const res = await fetch(`${hub.url}/api/rows/seen/example-owner`, { method: 'PATCH', headers: auth, body: JSON.stringify({ kind: 'ack', entries: { [KEY7]: 'x' } }) })
    expect(res.status).toBe(403)
  })
})

describe('bindings: POST /api/rows/bindings (#2229)', () => {
  it('creates a binding and returns it with the row after the write', async () => {
    const { hub } = await rig()
    const res = await post(hub, '/api/rows/bindings', { threadId: 'thr-1', subject: KEY8 })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { threadId: string; subject: string; bound: boolean; row: Row }
    expect(body).toMatchObject({ threadId: 'thr-1', subject: KEY8, bound: true })
    expect(body.row).toEqual(await rowOf(hub, KEY8))
  })

  it('no longer answers at the old path /api/bindings (#4011)', async () => {
    const { hub } = await rig()
    expect((await post(hub, '/api/bindings', { threadId: 'thr-1', subject: KEY8 })).status).toBe(404)
  })

  it('answers 404 for an unknown thread, 409 for a bound one, 400 for a non-subject key, and 403 when read-only', async () => {
    const { hub } = await rig()
    expect((await post(hub, '/api/rows/bindings', { threadId: 'thr-none', subject: KEY8 })).status).toBe(404)
    await post(hub, '/api/rows/bindings', { threadId: 'thr-1', subject: KEY8 })
    expect((await post(hub, '/api/rows/bindings', { threadId: 'thr-1', subject: KEY7 })).status).toBe(409)
    expect((await post(hub, '/api/rows/bindings', { threadId: 'thr-1', subject: 'nope' })).status).toBe(400)
    const readOnly = await rig({ allowCommands: false })
    expect((await post(readOnly.hub, '/api/rows/bindings', { threadId: 'thr-1', subject: KEY8 })).status).toBe(403)
  })
})

describe('marker writes: POST /api/rows/{id}/log (#2229)', () => {
  const actionEntries = async (read: Promise<Array<{ layer: string }>>) => (await read).filter((e) => e.layer === 'action')
  it('appends an issue-status attempt that the bridge row log reads back, and returns the entry', async () => {
    const { hub, bridge } = await rig()
    const res = await post(hub, `/api/rows/${encodeURIComponent(KEY7)}/log`, { status: 'blocked', reason: 'waiting on #3', outcome: 'accepted' })
    expect(res.status).toBe(201)
    const created = (await res.json()) as { kind: string; layer: string; entry: Record<string, unknown> }
    expect(created).toMatchObject({ kind: 'attempt', layer: 'action', entry: { op: 'issue-status', actor: 'automation', outcome: 'accepted', httpStatus: 200 } })
    // The hub also logs the row's first `core` transition; this test reads the attempt.
    const entries = await until(() => actionEntries(bridge.log.read('Acme/App#7')), (read) => read.length === 1)
    expect(entries[0]).toMatchObject({ kind: 'attempt', layer: 'action', entry: { op: 'issue-status', args: { status: 'blocked', reason: 'waiting on #3' } } })
    const log = (await (await fetch(`${hub.url}/api/rows/${encodeURIComponent(KEY7)}/log`, { headers: auth })).json()) as { entries: Array<{ layer: string }> }
    expect(log.entries.filter((e) => e.layer === 'action')).toHaveLength(1)
  })

  it('records a failed write with its text, 404s a key with no row, 400s a bad body, and 403s when read-only', async () => {
    const { hub, bridge } = await rig()
    const path = `/api/rows/${encodeURIComponent(KEY7)}/log`
    expect((await post(hub, path, { status: 'blocked', outcome: 'failed', text: 'gh said 502' })).status).toBe(201)
    const [entry] = await until(() => actionEntries(bridge.log.read('Acme/App#7')), (read) => read.length === 1)
    expect(entry).toMatchObject({ entry: { outcome: 'failed', httpStatus: 500, error: 'gh said 502' } })
    expect((await post(hub, `/api/rows/${encodeURIComponent('story:Acme/App#999')}/log`, { status: 'blocked', outcome: 'accepted' })).status).toBe(404)
    expect((await post(hub, path, { outcome: 'accepted' })).status).toBe(400)
    const readOnly = await rig({ allowCommands: false })
    expect((await post(readOnly.hub, path, { status: 'blocked', outcome: 'accepted' })).status).toBe(403)
  })
})

describe('bridge bindings win over the shared adopted set (#2229 review)', () => {
  it('mergeLedger reads the picker.db adoption of a thread, not the shared record for it, and the shared set fills the rest', () => {
    const report = { launches: [], adopted: { 'thr-1': KEY8 }, snoozes: [], automation: [] }
    const shared: SharedRead = { launches: [], snoozes: [], automation: [], threadRecords: new Map(), startQueue: [], adopted: { 'thr-1': KEY7, 'thr-2': KEY7 }, disabledRepos: [], autostartRepos: null, threadLimitPrefs: {}, autostartRecords: [] }
    expect(mergeLedger([report], shared, () => undefined).adopted).toEqual({ 'thr-1': KEY8, 'thr-2': KEY7 })
  })

  it('refuses with 409 a thread the shared set binds to another subject, and repeats ok for the same subject', async () => {
    const { hub, raw } = await rig({ seed: async (store) => void (await store.putRecords('adopted', { 'thr-1': KEY7 })) })
    expect((await verb(hub, KEY8, 'bind', { threadId: 'thr-1' })).status).toBe(409)
    expect((await post(hub, '/api/rows/bindings', { threadId: 'thr-1', subject: KEY8 })).status).toBe(409)
    expect(await raw.getAllRecords('adopted')).toEqual({ 'thr-1': KEY7 })
    expect((await verb(hub, KEY7, 'bind', { threadId: 'thr-1' })).status).toBe(200)
  })
})

describe('the shared adopted set has a removal path (#2229 review)', () => {
  const connectAgent = async (hub: RunningHub): Promise<WebSocket> => {
    const socket = new WebSocket(`ws://127.0.0.1:${hub.port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    await new Promise((resolve) => socket.once('open', resolve))
    socket.on('message', (data) => {
      const message = JSON.parse(String(data)) as { requestId?: string }
      if (typeof message.requestId === 'string') socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: {} }))
    })
    socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: null, bootId: 'b', lastSeq: 0 }))
    socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [linkThread(1)] }))
    cleanups.push(() => void socket.close())
    return socket
  }

  it('threads :delete removes the thread record from the shared set and names it in ledger:changes', async () => {
    const { hub, raw } = await rig({ threads: false })
    await connectAgent(hub)
    await until(async () => (await (await fetch(`${hub.url}/api/threads/thr-1`, { headers: auth })).status), (status) => status === 200)
    expect((await verb(hub, KEY8, 'bind', { threadId: 'thr-1' })).status).toBe(200)
    expect(await raw.getAllRecords('adopted')).toEqual({ 'thr-1': KEY8 })
    expect((await post(hub, '/api/threads/thr-1:delete')).status).toBe(200)
    expect(await raw.getAllRecords('adopted')).toEqual({})
    const changes = (await raw.readAfter('ledger:changes', '0')).map((e) => e.entry)
    expect(changes.filter((e) => JSON.stringify(e) === JSON.stringify({ set: 'adopted', id: 'thr-1' }))).toHaveLength(2)
  })

  it('a bridge no longer reads the binding after the delete', async () => {
    const { hub, bridge } = await rig({ threads: false })
    await connectAgent(hub)
    await until(async () => (await fetch(`${hub.url}/api/threads/thr-1`, { headers: auth })).status, (status) => status === 200)
    await verb(hub, KEY8, 'bind', { threadId: 'thr-1' })
    await until(() => bridge.ledger.adopted(), (adopted) => 'thr-1' in adopted)
    await post(hub, '/api/threads/thr-1:delete')
    await until(() => bridge.ledger.adopted(), (adopted) => !('thr-1' in adopted))
  })

  it('prunes a record whose thread no agent has reported for 14 days, and keeps one whose thread is reported', async () => {
    let clock = Date.parse('2026-11-06T12:00:00.000Z')
    const { raw } = await rig({ now: () => clock, seed: async (store) => void (await store.putRecords('adopted', { 'thr-gone': KEY7, 'thr-1': KEY8 })) })
    // The first pass only notes when each unreported thread went missing.
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(Object.keys(await raw.getAllRecords('adopted')).sort()).toEqual(['thr-1', 'thr-gone'])
    clock += 13 * 24 * 60 * 60_000
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(Object.keys(await raw.getAllRecords('adopted')).sort()).toEqual(['thr-1', 'thr-gone'])
    clock += 2 * 24 * 60 * 60_000
    await until(async () => Object.keys(await raw.getAllRecords('adopted')).sort(), (ids) => ids.length === 1)
    expect(await raw.getAllRecords('adopted')).toEqual({ 'thr-1': KEY8 })
    expect((await raw.readAfter('ledger:changes', '0')).map((e) => e.entry)).toContainEqual({ set: 'adopted', id: 'thr-gone' })
  })

  it('has no unbind op: the hub serves no verb or method that clears a binding other than thread deletion', async () => {
    const { hub } = await rig()
    expect((await verb(hub, KEY8, 'unbind', { threadId: 'thr-1' })).status).toBe(405)
  })
})

describe('rows/{id}:cancel takes the press claim (#2229 review)', () => {
  it('answers 409 and leaves the press queued while another bridge holds start-queue:claim:<key>', async () => {
    const { hub, raw } = await rig()
    await putQueuedPress(raw, KEY7, { op: 'start' }, 'alpha', 1)
    expect(await raw.claimLease(`start-queue:claim:${KEY7}`, 'beta', 60_000)).toBe(true)
    const res = await verb(hub, KEY7, 'cancel')
    expect(res.status).toBe(409)
    expect(((await res.json()) as { message: string }).message).toMatch(/being launched/)
    expect(Object.keys(await raw.getAllRecords('start-queue'))).toEqual([KEY7])
    await raw.releaseLease(`start-queue:claim:${KEY7}`, 'beta')
    expect((await verb(hub, KEY7, 'cancel')).status).toBe(200)
    expect(await raw.getAllRecords('start-queue')).toEqual({})
  })

  it('releases its own claim after a cancel, so a bridge can claim the key again', async () => {
    const { hub, raw } = await rig()
    await putQueuedPress(raw, KEY7, { op: 'start' }, 'alpha', 1)
    await verb(hub, KEY7, 'cancel')
    expect(await raw.claimLease(`start-queue:claim:${KEY7}`, 'beta', 60_000)).toBe(true)
  })
})

describe('seen belongs to the hub viewer (#2229 review)', () => {
  it('answers 403 to a PATCH or GET for any login but the viewer, and writes nothing', async () => {
    const { hub, bridge } = await rig()
    const patch = await fetch(`${hub.url}/api/rows/seen/someone-else`, { method: 'PATCH', headers: auth, body: JSON.stringify({ kind: 'ack', entries: { [KEY7]: 'x' } }) })
    expect(patch.status).toBe(403)
    expect((await fetch(`${hub.url}/api/rows/seen/someone-else`, { headers: auth })).status).toBe(403)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(bridge.seen.has('someone-else')).toBe(false)
  })

  it('answers 403 to every login but "local" when the hub resolves no viewer, and keeps the record under "local"', async () => {
    const raw = createMemoryStateStore()
    const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') })
    await mirror.saveIssues(REPO, [issue(7)], [7], [])
    await mirror.savePrs(REPO, [], [], [])
    await mirror.saveMeta(REPO, META)
    const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, allowCommands: true })
    cleanups.push(() => hub.stop())
    expect((await fetch(`${hub.url}/api/rows/seen/example-owner`, { headers: auth })).status).toBe(403)
    expect(await (await fetch(`${hub.url}/api/rows/seen`, { headers: auth })).json()).toMatchObject({ login: 'local', ack: {} })
    const patch = await fetch(`${hub.url}/api/rows/seen/local`, { method: 'PATCH', headers: auth, body: JSON.stringify({ kind: 'ack', entries: { [KEY7]: 'x' } }) })
    expect(patch.status).toBe(200)
    expect(((await patch.json()) as { ack: Record<string, string> }).ack).toEqual({ [KEY7]: 'x' })
  })

  it('GET /api/rows/seen names the hub viewer (lowercase login) and answers that viewer\'s record', async () => {
    const { hub, bridge } = await rig()
    await bridge.seen.write('example-owner', 'ack', { [KEY7]: 'ready' })
    await until(async () => (await (await fetch(`${hub.url}/api/rows/seen`, { headers: auth })).json()) as { ack: Record<string, string> }, (body) => body.ack[KEY7] === 'ready')
    const body = (await (await fetch(`${hub.url}/api/rows/seen`, { headers: auth })).json()) as Record<string, unknown>
    expect(body).toMatchObject({ login: 'example-owner', ack: { [KEY7]: 'ready' }, 'new-clicked': {}, 'new-cleared': {} })
  })

  it('answers 404 at the old top-level /api/seen paths', async () => {
    const { hub } = await rig()
    expect((await fetch(`${hub.url}/api/seen`, { headers: auth })).status).toBe(404)
    expect((await fetch(`${hub.url}/api/seen/example-owner`, { method: 'PATCH', headers: auth, body: JSON.stringify({ kind: 'ack', entries: {} }) })).status).toBe(404)
  })
})

describe('bind shares the repo lock with the row verbs (#2274 review)', () => {
  it('takes one lock key, the lowercase repo, for POST /api/rows/bindings, the bind verb and a snooze on that repo', async () => {
    const keys: string[] = []
    const real = createRepoLock()
    const { hub } = await rig({ repoLock: { run: (repo, work) => (keys.push(repo), real.run(repo, work)) } })
    expect((await verb(hub, KEY7, 'snooze', { until: FUTURE })).status).toBe(200)
    expect((await verb(hub, KEY8, 'bind', { threadId: 'thr-1' })).status).toBe(200)
    const bound = await post(hub, '/api/rows/bindings', { threadId: 'thr-1', subject: KEY8 })
    expect(bound.status).toBe(201)
    expect(keys).toEqual(['acme/app', 'acme/app', 'acme/app'])
  })

  it('runs a bind after a verb that holds the repo, and not before it', async () => {
    const events: string[] = []
    const real = createRepoLock()
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => { release = resolve })
    let first = true
    const lock = { run: <T,>(repo: string, work: () => Promise<T>): Promise<T> => real.run(repo, async () => { if (first) { first = false; events.push('first:start'); await held; events.push('first:end') } else events.push('second:start'); return work() }) }
    const { hub } = await rig({ repoLock: lock })
    const slow = verb(hub, KEY7, 'snooze', { until: FUTURE })
    await until(() => events.length, (n) => n === 1)
    const bind = post(hub, '/api/rows/bindings', { threadId: 'thr-1', subject: KEY8 })
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(events).toEqual(['first:start'])
    release()
    await Promise.all([slow, bind])
    expect(events).toEqual(['first:start', 'first:end', 'second:start'])
  })
})
