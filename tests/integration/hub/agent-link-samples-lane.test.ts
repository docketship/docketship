// docketship#5532: the Fleet panel read `0 / 0 BUSY` while both agents were connected, because the hub applies the messages of one agent socket one at a time and a `samples` message with the
// machine's load waits behind every earlier message, including one whose store write has not settled. A raw socket plays the agent: hello, then samples, against a store whose `retain` never settles.
import type { Server } from 'node:http'
import { WebSocket } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import type { SamplesMessage } from '../../../packages/hub/src/agent-link.ts'
import { createAgentLink, createHubApp, createMemoryThreadStore, type AgentLink, type ThreadStore } from '../../../packages/hub/src/index.ts'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const RESOURCES = { sampledAt: 1_796_654_171_106, cpuUtilization: 0.4, cpuCount: 12, availableMemoryBytes: 44_700_319_744, totalMemoryBytes: 68_719_476_736, loadOne: 3.2 }

const servers: Server[] = []
const links: AgentLink[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const link of links.splice(0)) link.close()
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

/** A thread store whose `retain` (the hello's write of the machine's boot) never settles, as a store that has lost its connection behaves. */
const stalledStore = (): ThreadStore => ({ ...createMemoryThreadStore(), retain: () => new Promise<void>(() => undefined) })

async function connect(store: ThreadStore, stuck: (samples: SamplesMessage) => boolean = () => false, log: (line: string) => void = () => undefined, slowSampleMs?: number): Promise<{ received: SamplesMessage[]; socket: WebSocket }> {
  const received: SamplesMessage[] = []
  const link = createAgentLink({ store, timeoutMs: 5000, log, newId: () => 'id', ...(slowSampleMs === undefined ? {} : { slowSampleMs }), onSamples: (_machineId, samples) => { if (stuck(samples)) return new Promise<void>(() => undefined); received.push(samples); return Promise.resolve() } })
  links.push(link)
  const { server, port } = await listenHub(createHubApp({ token: TOKEN, version: '1', link }))
  servers.push(server)
  const socket = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  return { received, socket }
}

const welcomed = (socket: WebSocket): Promise<void> => new Promise((resolve) => socket.on('message', (data) => { if ((JSON.parse(data.toString()) as { kind: string }).kind === 'welcome') resolve() }))

describe('agent link: a samples message does not wait for an earlier store write', () => {
  it('hands the resources sample to onSamples while the hello of the same socket is still writing the store', async () => {
    const { received, socket } = await connect(stalledStore())
    const welcome = welcomed(socket)
    socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'alpha', agentVersion: '0', t3EnvironmentId: null, bootId: 'b', lastSeq: 0, commandKinds: ['welcome'] }))
    await welcome
    socket.send(JSON.stringify({ v: 1, kind: 'samples', resources: RESOURCES }))
    const deadline = Date.now() + 2000
    while (received.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    expect(received).toEqual([{ v: 1, kind: 'samples', resources: RESOURCES }])
  })

  it('applies two samples messages of one socket in the order they arrived', async () => {
    const { received, socket } = await connect(createMemoryThreadStore())
    const welcome = welcomed(socket)
    socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'alpha', agentVersion: '0', t3EnvironmentId: null, bootId: 'b', lastSeq: 0, commandKinds: ['welcome'] }))
    await welcome
    socket.send(JSON.stringify({ v: 1, kind: 'samples', resources: { ...RESOURCES, loadOne: 1 } }))
    socket.send(JSON.stringify({ v: 1, kind: 'samples', resources: { ...RESOURCES, loadOne: 2 } }))
    const deadline = Date.now() + 2000
    while (received.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    expect(received.map((m) => m.resources?.loadOne)).toEqual([1, 2])
  })

  // 2026-12-22: after a hub restart one usage write never settled, and every load reading behind it waited: the hub showed no machine for as long as it ran.
  const hello = { v: 1, kind: 'hello', machineId: 'alpha', agentVersion: '0', t3EnvironmentId: null, bootId: 'b', lastSeq: 0, commandKinds: ['welcome'] }
  const STUCK = { v: 1, kind: 'samples', openrouter: { at: '2026-12-22T19:56:40.000Z', keys: [{ accountKey: 'a'.repeat(16), spendUsd: 1, remainingUsd: 9, resetsAt: null }] } }

  it('hands on the load reading while an earlier sample of another kind is still being stored, and logs which one is stuck', async () => {
    const lines: string[] = []
    const { received, socket } = await connect(createMemoryThreadStore(), (samples) => samples.openrouter !== undefined, (line) => void lines.push(line), 30)
    const welcome = welcomed(socket)
    socket.send(JSON.stringify(hello))
    await welcome
    socket.send(JSON.stringify(STUCK))
    socket.send(JSON.stringify({ v: 1, kind: 'samples', resources: RESOURCES }))
    await expect.poll(() => received.map((s) => s.resources?.loadOne), { timeout: 2000 }).toEqual([3.2])
    await expect.poll(() => lines.filter((l) => l.includes('still storing')), { timeout: 2000 }).toEqual(["agent link: alpha's openrouter sample is still storing after 0 s; later openrouter samples wait for it"])
  })
})
