// docketship#5006: a machine that goes offline (a Mac that sleeps keeps its socket open at the TCP level). The hub pings each agent link and closes one that stops answering, holds a thread command for a
// machine that is offline until it returns, and writes every disconnect before the store closes on shutdown. The agents here are raw `ws` clients, so a test can stop one from answering pings.
// No test reaches T3, `gh` or the network beyond 127.0.0.1.
import type { Server } from 'node:http'
import { WebSocket } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { startDelivery, resendDelivery, type DeliveryDeps, type RecordBase } from '../../../packages/hub/src/automation-delivery.ts'
import { AgentNotConnected } from '../../../packages/hub/src/agent-command-error.ts'
import { createAgentLink, createHubApp, createMemoryThreadStore, type AgentLink, type ThreadStore } from '../../../packages/hub/src/index.ts'
import type { AutomationRecord } from '../../../src/core/model.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { threadOf } from '../../helpers/hub-rig.js'

const TOKEN = 'test-token'
const HEARTBEAT = { intervalMs: 20, limitMs: 150 }
const servers: Server[] = []
const links: AgentLink[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const link of links.splice(0)) link.close()
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
async function until(done: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (done()) return
    await sleep(10)
  }
  throw new Error(`never: ${what}`)
}

async function startHub(store: ThreadStore = createMemoryThreadStore(), logs: string[] = []): Promise<{ link: AgentLink; port: number }> {
  const link = createAgentLink({ store, timeoutMs: 5000, log: (line) => void logs.push(line), newId: (() => { let n = 0; return () => `id-${(n += 1)}` })(), heartbeat: HEARTBEAT })
  links.push(link)
  const { server, port } = await listenHub(createHubApp({ token: TOKEN, version: '1', link }))
  servers.push(server)
  return { link, port }
}

interface FakeAgent { inbox: Array<{ kind: string; requestId?: string }>; socket: WebSocket }
/** A machine's agent. `pong: false` stops the socket answering the hub's pings, as a sleeping machine does. */
async function connect(port: number, machineId: string, options: { pong?: boolean } = {}): Promise<FakeAgent> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` }, autoPong: options.pong !== false })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  const agent: FakeAgent = { inbox: [], socket }
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as { kind: string; requestId?: string }
    agent.inbox.push(message)
    if (message.requestId !== undefined) socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: {} }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId, agentVersion: '0', t3EnvironmentId: null, bootId: `boot-${machineId}`, lastSeq: 0 }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [threadOf(7, 'p-1')] }))
  return agent
}
const commands = (agent: FakeAgent): number => agent.inbox.filter((m) => m.requestId !== undefined).length

describe('the agent link heartbeat (docketship#5006)', () => {
  it('keeps a machine whose agent answers pings connected', async () => {
    const { link, port } = await startHub()
    await connect(port, 'beta')
    await until(() => link.connected().includes('beta'), 'beta connected')
    await sleep(HEARTBEAT.limitMs * 3)
    expect(link.connected()).toEqual(['beta'])
  })

  it('marks a machine disconnected and closes its socket when no pong arrives, and sends it no command after that', async () => {
    const { link, port } = await startHub()
    const agent = await connect(port, 'beta', { pong: false })
    await until(() => link.connected().includes('beta'), 'beta connected')
    await until(() => !link.connected().includes('beta'), 'beta marked disconnected')
    await until(() => agent.socket.readyState === WebSocket.CLOSED, 'the hub closed the socket')
    expect((await link.machineStatus('beta')).connected).toBe(false)
    const before = commands(agent)
    const launch = { title: 't', brief: 'b', modelSelection: { instanceId: 'i', model: 'm' }, runtimeMode: 'full-access', interactionMode: 'default', worktree: { strategy: 'new' }, threadId: 'x', launch: { subjectKey: 'story:o/r#1', kind: 'start' } } as never
    await expect(link.launchOn('beta', launch)).rejects.toBeInstanceOf(AgentNotConnected)
    await expect(link.command(threadOf(7, 'p-1').threadId, 'message', 'hello')).rejects.toBeInstanceOf(AgentNotConnected)
    expect(commands(agent)).toBe(before)
  })
})

describe('a thread command for an offline machine (docketship#5006)', () => {
  const BASE: RecordBase = { threadId: threadOf(7, 'p-1').threadId, rule: 'nudge', key: null, value: null }
  function deliveryRig() {
    let at = Date.parse('2026-11-30T12:00:00.000Z')
    const store = new Map<string, AutomationRecord>()
    const warnings: string[] = []
    const deps: DeliveryDeps = {
      holds: async () => true,
      now: () => new Date(at),
      put: async (id, record) => void store.set(id, record),
      mark: async (id, status, record) => void store.set(id, { ...record, status }),
      warn: (line) => void warnings.push(line),
    }
    return { deps, store, warnings, minutes: (n: number) => void (at += n * 60_000 + 1_000) }
  }

  it('is held while the machine is offline and delivered when it reconnects, however many resends it takes', async () => {
    const { link, port } = await startHub()
    const first = await connect(port, 'beta')
    await until(() => link.connected().includes('beta'), 'beta connected')
    first.socket.terminate()
    await until(() => !link.connected().includes('beta'), 'beta disconnected')
    const r = deliveryRig()
    const send = async () => link.command(BASE.threadId, 'message', 'wake up')
    const started = await startDelivery(r.deps, { effect: null, create: () => ({ id: 'hub:1', record: BASE, payload: { action: { rule: 'nudge', threadId: BASE.threadId, subject: 'story:o/r#7' } as never } }), send })
    expect(started.outcome).toBe('failed')
    // More resends than the five attempts a record may spend: none of them counts while the machine is offline.
    for (let resend = 0; resend < 7; resend += 1) {
      r.minutes(2)
      const record = { ...r.store.get('hub:1')!, commandId: 'hub:1' }
      const result = await resendDelivery(r.deps, record, 'hub:1', { send })
      expect(result.outcome).toBe('failed')
      expect(r.store.get('hub:1')).toEqual(expect.objectContaining({ status: 'pending', attempts: 1 }))
    }
    const back = await connect(port, 'beta')
    await until(() => link.connected().includes('beta'), 'beta reconnected')
    r.minutes(2)
    const delivered = await resendDelivery(r.deps, { ...r.store.get('hub:1')!, commandId: 'hub:1' }, 'hub:1', { send })
    expect(delivered.outcome).toBe('sent')
    expect(r.store.get('hub:1')?.status).toBe('sent')
    expect(back.inbox.filter((m) => m.kind === 'message')).toHaveLength(1)
    expect(r.warnings.filter((w) => w.includes('dropped'))).toEqual([])
  })
})

describe('hub shutdown (docketship#5006)', () => {
  it('records each machine disconnect before the store closes, so no write finds a closed database', async () => {
    const inner = createMemoryThreadStore()
    let open = true
    const store: ThreadStore = {
      ...inner,
      setDisconnected: async (machineId, at) => {
        if (!open) throw new Error('database is not open')
        await sleep(30)
        await inner.setDisconnected(machineId, at)
      },
    }
    const logs: string[] = []
    const { link, port } = await startHub(store, logs)
    await connect(port, 'beta')
    await until(() => link.connected().includes('beta'), 'beta connected')
    link.close()
    await link.settled()
    open = false
    await sleep(100)
    expect(logs.filter((line) => line.includes('database is not open'))).toEqual([])
    expect((await inner.meta('beta'))?.disconnectedAt).not.toBeUndefined()
  })
})
