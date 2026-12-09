// The hub side of the agent link, driven by the real agent from packages/agent against a fixture T3 database and a fake T3 client.
import type { Server } from 'node:http'
import { WebSocket } from 'ws'
import { afterAll, describe, expect, it } from 'vitest'
import { HubToAgentSchema, type HubToAgentMessage } from '@docketship/contracts'
import { createAgent, createT3Commands, createT3ThreadReader, createWsSocketFactory, type Agent, type SocketFactory, type T3CommandClient, type ThreadReader } from '../../../packages/agent/src/index.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.js'
import { createAgentLink, createHubApp, createMemoryThreadStore, type AgentLink, type AgentLinkOptions } from '../../../packages/hub/src/index.ts'
import { threadIdFor } from '../../../src/core/work.js'
import type { MirrorIssue } from '../../../src/github-mirror/types.js'
import { createParkedReader } from '../../../packages/hub/src/parked.ts'
import { createFixture, fakeClient, T1, T2 } from '../agent/agent-fixture.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const NOW = new Date('2026-10-09T12:00:00.000Z')
const auth = { Authorization: `Bearer ${TOKEN}` }

const servers: Server[] = []
const stops: Array<() => void> = []
const links: AgentLink[] = []
afterAll(async () => {
  for (const stop of stops) stop()
  for (const link of links) link.close()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

interface Hub {
  base: string
  link: AgentLink
  port: number
  server: Server
}
async function startHub(timeoutMs = 5000, stateStore?: StateStore, parkedFor?: AgentLinkOptions['parkedFor'], launchedFor?: AgentLinkOptions['launchedFor']): Promise<Hub> {
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs, log: () => {}, ...(parkedFor === undefined ? {} : { parkedFor }), ...(launchedFor === undefined ? {} : { launchedFor }), newId: (() => { let n = 0; return () => `req-${++n}` })() })
  links.push(link)
  const app = createHubApp({ token: TOKEN, version: '1', ...(stateStore === undefined ? { link } : { stateStore }) })
  const { server, port, base } = await listenHub(app)
  servers.push(server)
  return { base, link, port, server }
}

interface Rig {
  agent: Agent
  /** Messages the hub sent to the agent, parsed. */
  inbox: HubToAgentMessage[]
  client: T3CommandClient
  settled: Array<{ threadId: string }>
  fx: ReturnType<typeof createFixture>
}
function startAgent(hub: Hub, fx: ReturnType<typeof createFixture>, bootId: string, reader?: ThreadReader, extra: { archiveQuiet?: boolean; archived?: string[] } = {}): Rig {
  const { client: base } = fakeClient()
  const settled: Array<{ threadId: string }> = []
  const client: T3CommandClient = { ...base, settleThread: async (input) => { settled.push({ threadId: input.threadId }); return { sequence: 1 } }, archiveThread: async (input) => { extra.archived?.push(`${input.threadId}:${input.commandId}`); return { sequence: 1 } } }
  const inbox: HubToAgentMessage[] = []
  const createSocket: SocketFactory = (url, handlers) =>
    createWsSocketFactory(TOKEN)(url, { ...handlers, onMessage: (data) => { inbox.push(HubToAgentSchema.parse(JSON.parse(data))); handlers.onMessage(data) } })
  const agent = createAgent({
    hubUrl: `ws://127.0.0.1:${hub.port}/agent-link`,
    machineId: 'machine-1',
    agentVersion: '0.0.0-test',
    t3EnvironmentId: null,
    bootId,
    reader: reader ?? createT3ThreadReader({ dbPath: fx.dbPath, now: () => NOW, warn: () => {} }),
    commands: createT3Commands({ client, newId: () => 'generated-id', openThread: async () => {}, environmentId: () => null, ...(extra.archiveQuiet === undefined ? {} : { archiveQuiet: extra.archiveQuiet }) }),
    createSocket,
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle) },
    log: () => {},
    pollIntervalMs: 0,
    reconnect: { baseMs: 20, maxMs: 50 },
  })
  stops.push(() => agent.stop())
  agent.start()
  return { agent, inbox, client, settled, fx }
}

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5000
  for (;;) {
    const value = await read()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`condition not met; last value ${JSON.stringify(value)}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

interface Page { total: number; data: Array<{ threadId: string; machineId: string; updatedAt: string; stale: boolean }> }
const list = async (hub: Hub, query = ''): Promise<Page> => (await fetch(`${hub.base}/api/threads${query}`, { headers: auth })).json() as Promise<Page>

describe('hub agent link', () => {
  it('lists the threads of a connected agent through GET /api/threads', async () => {
    const hub = await startHub()
    const fx = createFixture()
    fx.thread('thr-a', T1)
    fx.thread('thr-b', T2)
    startAgent(hub, fx, 'boot-1')
    const page = await until(() => list(hub), (p) => p.total === 2)
    expect(page.data.map((t) => t.threadId).sort()).toEqual(['thr-a', 'thr-b'])
    expect(page.data.every((t) => t.machineId === 'machine-1')).toBe(true)
    const one = await fetch(`${hub.base}/api/threads/thr-a`, { headers: auth })
    expect(one.status).toBe(200)
    expect(((await one.json()) as { threadId: string }).threadId).toBe('thr-a')
    const filtered = await list(hub, '?machineId=other')
    expect(filtered.total).toBe(0)
    const bad = await fetch(`${hub.base}/api/threads?bogus=1`, { headers: auth })
    expect(bad.status).toBe(400)
  })

  it('applies a change, resumes a reconnect with the same bootId, and replaces the threads on a new bootId', async () => {
    const hub = await startHub()
    const fx = createFixture()
    fx.thread('thr-a', T1)
    const first = startAgent(hub, fx, 'boot-1')
    await until(() => list(hub), (p) => p.total === 1)

    fx.thread('thr-a', T2)
    fx.thread('thr-c', T2)
    await first.agent.poll()
    const changed = await until(() => list(hub), (p) => p.total === 2)
    expect(changed.data.find((t) => t.threadId === 'thr-a')?.updatedAt).toBe(T2)

    // Same bootId: the hub holds the machine, so the new connection's hello gets a resume with the last seq it holds.
    first.agent.stop()
    const second = startAgent(hub, fx, 'boot-1')
    const resume = await until(() => second.inbox.find((m) => m.kind === 'resume'), (m) => m !== undefined)
    expect(resume).toEqual({ v: 1, kind: 'resume', afterSeq: 2 })
    expect((await list(hub)).total).toBe(2)

    // New bootId: the machine's threads are replaced by the new snapshot.
    second.agent.stop()
    const fresh = createFixture()
    fresh.thread('thr-z', T1)
    const third = startAgent(hub, fresh, 'boot-2')
    const replaced = await until(() => list(hub), (p) => p.data.length === 1 && p.data[0]?.threadId === 'thr-z')
    expect(third.inbox.some((m) => m.kind === 'resume')).toBe(false)
    expect(replaced.total).toBe(1)
  })

  it('sends a verb to the agent holding the thread and returns the reply; an unknown thread is a 404 Feathers error', async () => {
    const hub = await startHub()
    const fx = createFixture()
    fx.thread('thr-a', T1)
    const rig = startAgent(hub, fx, 'boot-1')
    await until(() => list(hub), (p) => p.total === 1)

    const res = await fetch(`${hub.base}/api/threads/thr-a:settle`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ threadId: 'thr-a', machineId: 'machine-1' })
    expect(rig.settled).toEqual([{ threadId: 'thr-a' }])

    const missing = await fetch(`${hub.base}/api/threads/nope:settle`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' })
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ name: 'NotFound', code: 404 })

    const conflict = await fetch(`${hub.base}/api/threads/thr-a:interrupt`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' })
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ name: 'Conflict' })
  })

  it('answers 408 when the agent does not reply within the timeout', async () => {
    const hub = await startHub(150)
    const fx = createFixture()
    fx.thread('thr-a', T1)
    const rig = startAgent(hub, fx, 'boot-1')
    await until(() => list(hub), (p) => p.total === 1)
    rig.agent.stop()
    // A silent peer: a raw socket that says hello and a snapshot for its own thread, then never replies.
    const raw = new WebSocket(`ws://127.0.0.1:${hub.port}/agent-link`, { headers: auth })
    await new Promise((resolve) => raw.once('open', resolve))
    raw.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'silent', agentVersion: '0', t3EnvironmentId: null, bootId: 'b', lastSeq: 0 }))
    const thread = { threadId: 'thr-s', title: 't', projectId: null, createdAt: T1, updatedAt: T1, settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null, parentThreadId: null, runs: [], messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null }
    raw.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [thread] }))
    await until(() => list(hub, '?machineId=silent'), (p) => p.total === 1)
    const res = await fetch(`${hub.base}/api/threads/thr-s:settle`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(408)
    expect(await res.json()).toMatchObject({ name: 'Timeout' })
    raw.close()
  })

  it('refuses a WebSocket connection without the token', async () => {
    const hub = await startHub()
    const status = await new Promise<number | string>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${hub.port}/agent-link`)
      socket.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
      socket.once('open', () => resolve('open'))
      socket.once('error', () => undefined)
    })
    expect(status).toBe(401)
    const wrong = await new Promise<number | string>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${hub.port}/agent-link`, { headers: { Authorization: 'Bearer nope' } })
      socket.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
      socket.once('open', () => resolve('open'))
      socket.once('error', () => undefined)
    })
    expect(wrong).toBe(401)
    const queryToken = await new Promise<number | string>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${hub.port}/agent-link?token=${TOKEN}`)
      socket.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
      socket.once('open', () => resolve('open'))
      socket.once('error', () => undefined)
    })
    expect(queryToken).toBe(401)
    const withHeader = await new Promise<string>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${hub.port}/agent-link`, { headers: auth })
      socket.once('open', () => { socket.close(); resolve('open') })
      socket.once('unexpected-response', () => resolve('refused'))
      socket.once('error', () => undefined)
    })
    expect(withHeader).toBe('open')
  })
})

const thread = (threadId: string, projectId: string | null = 'proj-1') => ({
  threadId, title: `title ${threadId}`, projectId, createdAt: T1, updatedAt: T1, settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null,
  parentThreadId: null, runs: [], messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null,
})
type RawThread = ReturnType<typeof thread>

interface Raw {
  ws: WebSocket
  inbox: HubToAgentMessage[]
  send(message: Record<string, unknown>): void
  closed: Promise<void>
}
/** A hand-driven agent: connects with the bearer header, says hello and records what the hub sends. */
async function rawAgent(hub: Hub, machineId: string, bootId: string): Promise<Raw> {
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/agent-link`, { headers: auth })
  stops.push(() => ws.terminate())
  const inbox: HubToAgentMessage[] = []
  ws.on('message', (data) => inbox.push(HubToAgentSchema.parse(JSON.parse(data.toString()))))
  const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()))
  await new Promise((resolve) => ws.once('open', resolve))
  const send = (message: Record<string, unknown>): void => ws.send(JSON.stringify(message))
  send({ v: 1, kind: 'hello', machineId, agentVersion: '0', t3EnvironmentId: null, bootId, lastSeq: 0 })
  return { ws, inbox, send, closed }
}
const snapshot = (seq: number, threads: RawThread[], reason: 'connect' | 'resume-gap' = 'connect') => ({ v: 1, kind: 'snapshot', seq, reason, threads })
const changes = (seq: number, threads: RawThread[], removedThreadIds: string[] = []) => ({ v: 1, kind: 'changes', seq, threads, removedThreadIds })
const ids = async (hub: Hub, query = ''): Promise<string[]> => (await list(hub, query)).data.map((t) => t.threadId).sort()
const post = (hub: Hub, path: string): Promise<Response> => fetch(`${hub.base}/api/threads/${path}`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' })

describe('hub agent link, review follow-ups', () => {
  it('reads held threads back after a hub restart over the same state store', async () => {
    const store = createMemoryStateStore()
    const first = await startHub(5000, store)
    const fx = createFixture()
    fx.thread('thr-a', T1)
    fx.thread('thr-b', T2)
    const rig = startAgent(first, fx, 'boot-1')
    await until(() => list(first), (p) => p.total === 2)
    rig.agent.stop()
    first.link.close()
    await new Promise<void>((resolve) => first.server.close(() => resolve()))
    const second = await startHub(5000, store)
    expect(await ids(second)).toEqual(['thr-a', 'thr-b'])
    const one = await fetch(`${second.base}/api/threads/thr-a`, { headers: auth })
    expect(one.status).toBe(200)
  })

  it('keeps the old threads, marked stale, when a new bootId sends no snapshot', async () => {
    const hub = await startHub()
    const fx = createFixture()
    fx.thread('thr-a', T1)
    const first = startAgent(hub, fx, 'boot-1')
    await until(() => list(hub), (p) => p.total === 1)
    first.agent.stop()
    const failing: ThreadReader = { read: async () => { throw new Error('t3 down') } }
    startAgent(hub, fx, 'boot-2', failing)
    const page = await until(() => list(hub, '?stale=true'), (p) => p.total === 1)
    expect(page.data[0]).toMatchObject({ threadId: 'thr-a', stale: true })
    expect((await list(hub, '?stale=false')).total).toBe(0)
  })

  it('clears stale when the new boot sends its snapshot', async () => {
    const hub = await startHub()
    const a = await rawAgent(hub, 'm1', 'b1')
    a.send(snapshot(1, [thread('thr-a')]))
    await until(() => ids(hub), (v) => v.length === 1)
    const b = await rawAgent(hub, 'm1', 'b2')
    await until(() => list(hub), (p) => p.data[0]?.stale === true)
    b.send(snapshot(1, [thread('thr-z')]))
    const page = await until(() => list(hub), (p) => p.data[0]?.threadId === 'thr-z')
    expect(page.data[0]?.stale).toBe(false)
  })

  it('ignores a snapshot below the held seq for the same boot, but a resume-gap snapshot or a new boot replaces', async () => {
    const hub = await startHub()
    const a = await rawAgent(hub, 'm1', 'b1')
    a.send(snapshot(5, [thread('thr-a')]))
    await until(() => ids(hub), (v) => v.length === 1)
    a.send(snapshot(3, [thread('thr-b')]))
    a.send(changes(6, [thread('thr-c')]))
    await until(() => ids(hub), (v) => v.includes('thr-c'))
    expect(await ids(hub)).toEqual(['thr-a', 'thr-c'])
    a.send(snapshot(3, [thread('thr-d')], 'resume-gap'))
    await until(() => ids(hub), (v) => v.join() === 'thr-d')
    const b = await rawAgent(hub, 'm1', 'b2')
    b.send(snapshot(1, [thread('thr-e')]))
    await until(() => ids(hub), (v) => v.join() === 'thr-e')
  })

  it('sends resume for a skipped changes seq and drops repeated, old and pre-snapshot batches', async () => {
    const hub = await startHub()
    const a = await rawAgent(hub, 'm1', 'b1')
    // Changes before any snapshot of this boot: dropped, and the hub asks for a replay from 0.
    a.send(changes(1, [thread('thr-early')]))
    await until(() => a.inbox, (m) => m.some((x) => x.kind === 'resume'))
    expect(a.inbox.find((m) => m.kind === 'resume')).toEqual({ v: 1, kind: 'resume', afterSeq: 0 })
    expect(await ids(hub)).toEqual([])
    a.send(snapshot(1, [thread('thr-a')]))
    a.send(changes(2, [thread('thr-b')]))
    await until(() => ids(hub), (v) => v.length === 2)
    a.send(changes(2, [thread('thr-repeat')]))
    a.send(changes(1, [thread('thr-old')]))
    // Skipped seq 3: not applied, the hub asks for a replay after seq 2.
    a.send(changes(4, [thread('thr-skip')]))
    await until(() => a.inbox, (m) => m.filter((x) => x.kind === 'resume').length === 2)
    expect(a.inbox.filter((m) => m.kind === 'resume')[1]).toEqual({ v: 1, kind: 'resume', afterSeq: 2 })
    expect(await ids(hub)).toEqual(['thr-a', 'thr-b'])
  })

  it('answers 409 naming both machines when two machines hold one threadId', async () => {
    const hub = await startHub()
    const a = await rawAgent(hub, 'm1', 'b1')
    const b = await rawAgent(hub, 'm2', 'b1')
    a.send(snapshot(1, [thread('thr-x')]))
    b.send(snapshot(1, [thread('thr-x')]))
    await until(() => list(hub), (p) => p.total === 2)
    for (const res of [await fetch(`${hub.base}/api/threads/thr-x`, { headers: auth }), await post(hub, 'thr-x:settle')]) {
      expect(res.status).toBe(409)
      const body = (await res.json()) as { name: string; message: string }
      expect(body.name).toBe('Conflict')
      expect(body.message).toContain('m1')
      expect(body.message).toContain('m2')
    }
  })

  // docketship#2744: a machine reconnected under a new host name and the hub held each of its 5,336 threads twice (8.4 MB of heap on a replica), and every verb on them answered 409.
  it('drops the threads a disconnected machine shares with a connected one, so a renamed machine is held once', async () => {
    const hub = await startHub()
    const old = await rawAgent(hub, 'host-old', 'b1')
    old.send(snapshot(1, [thread('thr-x'), thread('thr-y'), thread('thr-w')]))
    await until(() => list(hub), (p) => p.total === 3)
    old.ws.close()
    await old.closed
    const renamed = await rawAgent(hub, 'host-new', 'b2')
    renamed.send(snapshot(1, [thread('thr-x'), thread('thr-y'), thread('thr-z')]))
    await until(() => ids(hub), (held) => held.join() === 'thr-w,thr-x,thr-y,thr-z')
    const page = await list(hub)
    expect(page.total).toBe(4)
    expect(page.data.filter((t) => t.threadId === 'thr-x')).toHaveLength(1)
    expect((await fetch(`${hub.base}/api/threads/thr-x`, { headers: auth })).status).toBe(200)
    expect(hub.link.connected()).toEqual(['host-new'])
  })

  it('forgets a disconnected machine whose every thread a connected machine reports', async () => {
    const hub = await startHub()
    const old = await rawAgent(hub, 'host-old', 'b1')
    old.send(snapshot(1, [thread('thr-x'), thread('thr-y')]))
    await until(() => list(hub), (p) => p.total === 2)
    old.ws.close()
    await old.closed
    const renamed = await rawAgent(hub, 'host-new', 'b2')
    renamed.send(snapshot(1, [thread('thr-x'), thread('thr-y')]))
    await until(() => list(hub), (p) => p.data.length === 2 && p.data.every((t) => t.machineId === 'host-new'))
    expect(await ids(hub)).toEqual(['thr-x', 'thr-y'])
  })

  it('fails a command with 503 when the agent disconnects before it replies', async () => {
    const hub = await startHub()
    const a = await rawAgent(hub, 'm1', 'b1')
    a.send(snapshot(1, [thread('thr-a')]))
    await until(() => ids(hub), (v) => v.length === 1)
    const response = post(hub, 'thr-a:settle')
    await until(() => a.inbox, (m) => m.some((x) => x.kind === 'settle'))
    a.ws.terminate()
    const res = await response
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ name: 'Unavailable' })
  })

  it('answers 503, not a hang, for a command to a machine whose socket just closed', async () => {
    const hub = await startHub(300)
    const a = await rawAgent(hub, 'm1', 'b1')
    a.send(snapshot(1, [thread('thr-a')]))
    await until(() => ids(hub), (v) => v.length === 1)
    a.ws.terminate()
    const res = await post(hub, 'thr-a:settle')
    expect(res.status).toBe(503)
  })

  it('lets the newer socket win when two sockets claim one machineId', async () => {
    const hub = await startHub()
    const a = await rawAgent(hub, 'm1', 'b1')
    a.send(snapshot(1, [thread('thr-a')]))
    await until(() => ids(hub), (v) => v.length === 1)
    const b = await rawAgent(hub, 'm1', 'b1')
    await a.closed
    b.send(snapshot(2, [thread('thr-a')]))
    const response = post(hub, 'thr-a:settle')
    const settle = await until(() => b.inbox, (m) => m.some((x) => x.kind === 'settle'))
    const command = settle.find((x) => x.kind === 'settle')
    if (command === undefined) throw new Error('no settle command')
    b.send({ v: 1, kind: 'reply', requestId: command.requestId, ok: true, result: {} })
    expect((await response).status).toBe(200)
  })

  // docketship#2148: the hub tells the agent whether the story is parked, from its GitHub mirror, so the agent can decide to archive.
  describe('settle and the story parked state', () => {
    const REPO = 'acme/app'
    const STORY_THREAD = threadIdFor(`story:${REPO}#5`, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    const issue = (body: string): MirrorIssue => ({ number: 5, title: 'story', state: 'open', stateReason: null, body, url: 'u', updatedAt: T1, labels: [{ name: 'needs-decision' }], comments: [] })
    const mirrorOf = (issues: MirrorIssue[]) => ({ meta: async () => ({ repo: REPO, defaultBranch: 'develop', etag: null }), issue: async (_repo: string, number: number) => issues.find((held) => held.number === number) ?? null })
    const rig = async (issues: MirrorIssue[], launchedFor: AgentLinkOptions['launchedFor'] = async () => true) => {
      const reader = createParkedReader(mirrorOf(issues))
      const hub = await startHub(5000, undefined, reader, launchedFor)
      const fx = createFixture()
      fx.thread(STORY_THREAD, T1)
      const archived: string[] = []
      const agent = startAgent(hub, fx, 'boot-1', undefined, { archiveQuiet: true, archived })
      await until(() => list(hub), (p) => p.total === 1)
      const settle = async () => fetch(`${hub.base}/api/threads/${STORY_THREAD}:settle`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' })
      return { agent, archived, settle }
    }

    it('sends parked: true for a parked story, and the agent leaves the thread listed', async () => {
      const r = await rig([issue('## Parked\n- Which branch should it target?')])
      expect((await r.settle()).status).toBe(200)
      expect(r.agent.inbox.find((m) => m.kind === 'settle')).toMatchObject({ kind: 'settle', parked: true })
      expect(r.archived).toEqual([])
    })

    it('sends parked: false for a story that is not parked, and the agent archives the thread', async () => {
      const r = await rig([issue('No questions here.')])
      expect((await r.settle()).status).toBe(200)
      expect(r.agent.inbox.find((m) => m.kind === 'settle')).toMatchObject({ kind: 'settle', parked: false })
      expect(r.archived).toEqual([`${STORY_THREAD}:req-1:archive`])
    })

    it('sends launched: true for a thread in the hub ledger, and the agent archives it', async () => {
      const r = await rig([issue('No questions here.')], async () => true)
      expect((await r.settle()).status).toBe(200)
      expect(r.agent.inbox.find((m) => m.kind === 'settle')).toMatchObject({ kind: 'settle', launched: true })
    })

    it('sends launched: false for a thread the ledger does not hold, and the agent leaves it listed', async () => {
      const r = await rig([issue('No questions here.')], async () => false)
      expect((await r.settle()).status).toBe(200)
      expect(r.agent.inbox.find((m) => m.kind === 'settle')).toMatchObject({ kind: 'settle', launched: false })
      expect(r.archived).toEqual([])
    })

    it('omits launched when the hub cannot tell, and the agent leaves the thread listed', async () => {
      const r = await rig([issue('No questions here.')], async () => undefined)
      expect((await r.settle()).status).toBe(200)
      const sent = r.agent.inbox.find((m) => m.kind === 'settle')
      expect(sent).toBeDefined()
      expect(sent).not.toHaveProperty('launched')
      expect(r.archived).toEqual([])
    })

    it('omits parked when the mirror does not hold the story, and the agent leaves the thread listed', async () => {
      const r = await rig([])
      expect((await r.settle()).status).toBe(200)
      const sent = r.agent.inbox.find((m) => m.kind === 'settle')
      expect(sent).toBeDefined()
      expect(sent).not.toHaveProperty('parked')
      expect(r.archived).toEqual([])
    })
  })
})
