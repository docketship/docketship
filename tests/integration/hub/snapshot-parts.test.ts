// #2066: a snapshot larger than 100 threads travels as `snapshot-part` messages, so neither the agent nor the hub holds one 30 MB frame (a 3,000-thread snapshot took the hub from 165 MB to 500 MB RSS).
import type { Server } from 'node:http'
import { WebSocket } from 'ws'
import { afterAll, describe, expect, it } from 'vitest'
import type { AgentLinkThread, AgentToHubMessage } from '@docketship/contracts'
import { createAgent, type SocketHandlers } from '../../../packages/agent/src/index.js'
import { createAgentLink, createHubApp, createMemoryThreadStore, type AgentLink } from '../../../packages/hub/src/index.ts'
import { linkThread } from '../../helpers/link-threads.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
const servers: Server[] = []
const links: AgentLink[] = []
afterAll(async () => {
  for (const link of links) link.close()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

async function startHub(): Promise<{ base: string; port: number }> {
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 5000, log: () => {}, newId: () => 'req' })
  links.push(link)
  const { server, base, port } = await listenHub(createHubApp({ token: TOKEN, version: '1', link }))
  servers.push(server)
  return { base, port }
}
const ids = async (hub: { base: string }): Promise<string[]> => {
  const page = (await (await fetch(`${hub.base}/api/threads`, { headers: auth })).json()) as { data: Array<{ threadId: string }> }
  return page.data.map((t) => t.threadId).sort()
}
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5000
  for (;;) {
    const value = await read()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`condition not met; last value ${JSON.stringify(value)}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
async function connect(hub: { port: number }, machineId: string): Promise<{ send(message: unknown): void; close(): void }> {
  const raw = new WebSocket(`ws://127.0.0.1:${hub.port}/agent-link`, { headers: auth })
  await new Promise((resolve) => raw.once('open', resolve))
  const send = (message: unknown): void => raw.send(JSON.stringify(message))
  send({ v: 1, kind: 'hello', machineId, agentVersion: '0', t3EnvironmentId: null, bootId: 'b', lastSeq: 0 })
  return { send, close: () => raw.close() }
}
const part = (seq: number, index: number, parts: number, threads: AgentLinkThread[]) => ({ v: 1, kind: 'snapshot-part', seq, reason: 'connect', part: index, parts, threads })

describe('the hub applies a snapshot sent in parts (#2066)', () => {
  it('keeps every part\'s threads, drops the threads no part carried, and does so only when the last part lands', async () => {
    const hub = await startHub()
    const peer = await connect(hub, 'm-parts')
    peer.send({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [linkThread(1), linkThread(2)] })
    await until(() => ids(hub), (found) => found.length === 2)
    peer.send(part(2, 0, 3, [linkThread(1, 1), linkThread(3)]))
    peer.send(part(2, 1, 3, [linkThread(4)]))
    // Two of three parts: the new threads are visible, thr-2 is still held.
    expect(await until(() => ids(hub), (found) => found.includes('thr-4'))).toEqual(['thr-1', 'thr-2', 'thr-3', 'thr-4'])
    peer.send(part(2, 2, 3, [linkThread(5)]))
    expect(await until(() => ids(hub), (found) => !found.includes('thr-2'))).toEqual(['thr-1', 'thr-3', 'thr-4', 'thr-5'])
    peer.close()
  })

  it('ignores a part that does not follow the one before it, and drops threads only after a complete run', async () => {
    const hub = await startHub()
    const peer = await connect(hub, 'm-gap')
    peer.send({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [linkThread(1), linkThread(2)] })
    await until(() => ids(hub), (found) => found.length === 2)
    // Part 1 of 2 arrives without part 0: nothing is applied, so nothing is dropped.
    peer.send(part(2, 1, 2, [linkThread(9)]))
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(await ids(hub)).toEqual(['thr-1', 'thr-2'])
    peer.close()
  })
})

describe('the agent sends a large snapshot in parts (#2066)', () => {
  const rig = (count: number): { sent: AgentToHubMessage[]; start(): Promise<void> } => {
    const sent: AgentToHubMessage[] = []
    let handlers: SocketHandlers | undefined
    const threads = Array.from({ length: count }, (_, i) => linkThread(i))
    const agent = createAgent({
      hubUrl: 'ws://unused', machineId: 'm', agentVersion: 't', t3EnvironmentId: null, bootId: 'b', log: () => {},
      reader: { read: async () => ({ threads, problem: null }) }, commands: { run: async () => ({}) }, pollIntervalMs: 0,
      timers: { setTimeout: () => setTimeout(() => {}, 0), clearTimeout: () => {} },
      createSocket: (_url, h) => { handlers = h; return { send: (data) => { sent.push(JSON.parse(data) as AgentToHubMessage) }, close: () => {} } },
    })
    agent.start()
    return { sent, start: async () => { handlers?.onOpen(); await agent.poll() } }
  }

  it('sends 250 threads as three parts of one seq, none above 100 threads', async () => {
    const r = rig(250)
    await r.start()
    const parts = r.sent.filter((m) => m.kind === 'snapshot-part')
    expect(parts.map((m) => [m.part, m.parts, m.seq, m.threads.length])).toEqual([[0, 3, 1, 100], [1, 3, 1, 100], [2, 3, 1, 50]])
    expect(r.sent.some((m) => m.kind === 'snapshot')).toBe(false)
  })

  it('sends 100 threads or fewer as the one snapshot message every hub understands', async () => {
    const r = rig(100)
    await r.start()
    expect(r.sent.filter((m) => m.kind === 'snapshot')).toHaveLength(1)
    expect(r.sent.some((m) => m.kind === 'snapshot-part')).toBe(false)
  })
})
