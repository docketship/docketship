// #2066: the agent link keeps one copy of each thread (in the store), and drops a machine's threads after 7 days without a connection, and marks them stale until then.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createAgentLink, createMemoryThreadStore, createStateThreadStore, type AgentLink, type ThreadStore } from '../../../packages/hub/src/index.ts'
import { linkThread } from '../../helpers/link-threads.js'

const TOKEN = 'tok'
const DAY = 24 * 60 * 60_000
const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn()
})

async function rig(options: { store?: ThreadStore; clock?: { at: number } } = {}) {
  const store = options.store ?? createMemoryThreadStore()
  const clock = options.clock ?? { at: 0 }
  const link: AgentLink = createAgentLink({ store, timeoutMs: 1000, log: () => {}, newId: () => 'req', now: () => clock.at })
  const server: Server = createServer()
  link.attach(server, TOKEN)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => { link.close(); return new Promise<void>((resolve) => server.close(() => resolve())) })
  const port = (server.address() as AddressInfo).port
  async function connect(machineId: string, bootId: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject) })
    const send = (message: object): void => ws.send(JSON.stringify({ v: 1, ...message }))
    send({ kind: 'hello', machineId, agentVersion: 't', t3EnvironmentId: null, bootId, lastSeq: 0 })
    const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()))
    return { ws, send, close: async () => { ws.close(); await closed } }
  }
  const until = async (check: () => Promise<boolean>): Promise<void> => {
    for (let i = 0; i < 200; i += 1) {
      if (await check()) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error('condition not met')
  }
  return { store, link, clock, connect, until }
}

describe('agent link thread memory (#2066)', () => {
  it('reads no thread list from the store for a snapshot, a batch or a health message', async () => {
    const inner = createMemoryThreadStore()
    let machineReads = 0
    const store: ThreadStore = { ...inner, machine: async (id) => { machineReads += 1; return inner.machine(id) } }
    const { connect, until, link } = await rig({ store })
    const agent = await connect('m1', 'b1')
    await until(async () => (await inner.machine('m1')) !== undefined)
    const afterHello = machineReads
    agent.send({ kind: 'snapshot', seq: 1, reason: 'connect', threads: [linkThread(1), linkThread(2)] })
    await until(async () => (await link.list()).length === 2)
    agent.send({ kind: 'changes', seq: 2, threads: [linkThread(3)], removedThreadIds: ['thr-1'] })
    await until(async () => (await link.list()).length === 2 && (await link.get('thr-3')) !== undefined)
    agent.send({ kind: 'health', ok: true, t3Reachable: true })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(machineReads).toBe(afterHello)
    await agent.close()
  })

  it('marks the threads of a disconnected machine stale, drops them after 7 days, and keeps a connected machine', async () => {
    const { connect, until, link, clock } = await rig()
    const gone = await connect('gone', 'b1')
    const stays = await connect('stays', 'b2')
    gone.send({ kind: 'snapshot', seq: 1, reason: 'connect', threads: [linkThread(1)] })
    stays.send({ kind: 'snapshot', seq: 1, reason: 'connect', threads: [linkThread(2)] })
    await until(async () => (await link.list()).length === 2)
    await gone.close()
    await until(async () => (await link.list()).find((t) => t.threadId === 'thr-1')?.stale === true)
    expect((await link.list()).find((t) => t.threadId === 'thr-2')?.stale).toBe(false)
    clock.at = 7 * DAY - 1
    await link.sweep()
    expect((await link.list()).map((t) => t.threadId).sort()).toEqual(['thr-1', 'thr-2'])
    clock.at = 7 * DAY
    await link.sweep()
    expect((await link.list()).map((t) => t.threadId)).toEqual(['thr-2'])
    await stays.close()
  })

  it('counts a reconnect as the end of the disconnect', async () => {
    const { connect, until, link, clock } = await rig()
    const first = await connect('m1', 'b1')
    first.send({ kind: 'snapshot', seq: 1, reason: 'connect', threads: [linkThread(1)] })
    await until(async () => (await link.list()).length === 1)
    await first.close()
    await until(async () => (await link.list())[0]?.stale === true)
    clock.at = 5 * DAY
    const second = await connect('m1', 'b1')
    await until(async () => (await link.list())[0]?.stale === false)
    clock.at = 11 * DAY
    await link.sweep()
    expect((await link.list()).map((t) => t.threadId)).toEqual(['thr-1'])
    await second.close()
  })

  it('keeps the disconnect time in the store, so a hub restart does not reset the 7 days', async () => {
    const state = createMemoryStateStore()
    const clock = { at: 0 }
    const first = await rig({ store: createStateThreadStore(state), clock })
    const agent = await first.connect('m1', 'b1')
    agent.send({ kind: 'snapshot', seq: 1, reason: 'connect', threads: [linkThread(1)] })
    await first.until(async () => (await first.link.list()).length === 1)
    await agent.close()
    await first.until(async () => (await first.link.list())[0]?.stale === true)
    // A second hub process over the same state, 7 days later: it never saw the disconnect.
    clock.at = 7 * DAY
    const second = await rig({ store: createStateThreadStore(state), clock })
    await second.link.sweep()
    expect(await second.link.list()).toEqual([])
  })

  it('starts the 7 days at the first sweep for a machine the store holds as connected from before a restart', async () => {
    const state = createMemoryStateStore()
    const clock = { at: 0 }
    await createStateThreadStore(state).replace('m1', { bootId: 'b', lastSeq: 1, stale: false, threads: [linkThread(1)] })
    const { link } = await rig({ store: createStateThreadStore(state), clock })
    await link.sweep()
    clock.at = 7 * DAY - 1
    await link.sweep()
    expect(await link.list()).toHaveLength(1)
    clock.at = 7 * DAY
    await link.sweep()
    expect(await link.list()).toEqual([])
  })
})
