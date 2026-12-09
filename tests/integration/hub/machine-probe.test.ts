// docketship#3321: `POST /api/machines/{id}:probe` asks the machine's agent, over the agent link, to report now: its T3, its load and its free memory. A machine whose agent does not answer within
// the probe's wait reads `reachable: false`. The fake agents here speak the real link over a WebSocket; no test reaches T3.
import { WebSocket } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createMemoryThreadStore, type AgentLink } from '../../../packages/hub/src/index.ts'
import { listenHub } from '../../helpers/hub-listen.js'
import type { Server } from 'node:http'

const TOKEN = 'test-token'
const servers: Server[] = []
const links: AgentLink[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const link of links.splice(0)) link.close()
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

async function rig(probeTimeoutMs?: number) {
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 5000, log: () => {}, newId: (() => { let n = 0; return () => `req-${++n}` })() })
  links.push(link)
  const app = createHubApp({ token: TOKEN, version: '1', link, allowCommands: true, ...(probeTimeoutMs === undefined ? {} : { machineProbeTimeoutMs: probeTimeoutMs }) })
  const { server, base, port } = await listenHub(app)
  servers.push(server)
  /** An agent on the real link; `answer` is its reply to a `probe` op, or undefined to stay silent. */
  const connect = async (machineId: string, answer?: Record<string, unknown>) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    sockets.push(socket)
    socket.on('message', (data) => {
      const message = JSON.parse(String(data)) as { kind: string; requestId?: string; op?: string }
      if (message.kind === 'machine' && message.op === 'probe' && answer !== undefined) socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: { machine: answer } }))
    })
    await new Promise((resolve) => socket.once('open', resolve))
    socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId, agentVersion: '0', t3EnvironmentId: null, bootId: `boot-${machineId}`, lastSeq: 0, commandKinds: ['machine'] }))
    socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [] }))
    for (let i = 0; i < 200 && !link.connected().includes(machineId); i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    return socket
  }
  const probe = (id: string) => fetch(`${base}/api/machines/${id}:probe`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: '{}' })
  return { connect, probe, link }
}

describe('POST /api/machines/{id}:probe', () => {
  it('returns the reading a fake agent sends for the machine, with the age of the last message', async () => {
    const r = await rig()
    await r.connect('beta', { t3: 'ok', load: 1.5, freeMemMb: 2048 })
    const res = await r.probe('beta')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { reachable: boolean; lastSeenAgeS: number; t3: string; load: number; freeMemMb: number }
    expect(body).toMatchObject({ reachable: true, t3: 'ok', load: 1.5, freeMemMb: 2048 })
    expect(body.lastSeenAgeS).toBeGreaterThanOrEqual(0)
    expect(body.lastSeenAgeS).toBeLessThan(5)
  })

  it('carries a T3 error reading as t3 "error"', async () => {
    const r = await rig()
    await r.connect('beta', { t3: 'error', load: 0.2, freeMemMb: 512 })
    expect(await (await r.probe('beta')).json()).toMatchObject({ reachable: true, t3: 'error', load: 0.2, freeMemMb: 512 })
  })

  it('answers reachable false at once when the agent is gone, with the age since the machine was last heard', async () => {
    const r = await rig()
    const socket = await r.connect('beta', { t3: 'ok', load: 1, freeMemMb: 1 })
    socket.close()
    for (let i = 0; i < 200 && r.link.connected().includes('beta'); i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    const started = Date.now()
    const res = await r.probe('beta')
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { reachable: boolean; lastSeenAgeS: number | null; t3: unknown; load: unknown; freeMemMb: unknown }
    expect(body).toMatchObject({ reachable: false, t3: null, load: null, freeMemMb: null })
    expect(body.lastSeenAgeS).toBeGreaterThanOrEqual(0)
  })

  it('answers reachable false when a connected agent stays silent past the probe wait', async () => {
    const r = await rig(150)
    await r.connect('beta')
    const started = Date.now()
    const body = (await (await r.probe('beta')).json()) as { reachable: boolean }
    expect(body.reachable).toBe(false)
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('answers 404 for a machine the hub has never heard of', async () => {
    const r = await rig()
    expect((await r.probe('nowhere')).status).toBe(404)
  })
})
