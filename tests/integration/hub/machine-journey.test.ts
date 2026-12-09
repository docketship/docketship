// docketship#4012: `POST /api/machines/{id}:journey` runs one journey at one sha on the machine's agent, over the agent link (`journey-run` command), and answers the agent's run.
// `docketship swarm` sends it; the per-machine `POST /journey/run` HTTP route it replaces is deleted. The fake agents here speak the real link over a WebSocket.
import { WebSocket } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createMemoryThreadStore, type AgentLink } from '../../../packages/hub/src/index.ts'
import { listenHub } from '../../helpers/hub-listen.js'
import type { Server } from 'node:http'

const TOKEN = 'test-token'
const SHA = 'b'.repeat(40)
const REF = 'start-thread/start-offered'
const servers: Server[] = []
const links: AgentLink[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const link of links.splice(0)) link.close()
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

type Answer = { ok: true; journey: Record<string, unknown> } | { ok: false; code: string; message: string } | undefined

async function rig() {
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 5000, log: () => {}, newId: (() => { let n = 0; return () => `req-${++n}` })() })
  links.push(link)
  const app = createHubApp({ token: TOKEN, version: '1', link, allowCommands: true })
  const { server, base, port } = await listenHub(app)
  servers.push(server)
  const received: Array<Record<string, unknown>> = []
  /** An agent on the real link; `answer` is its reply to a `journey-run`, or undefined to stay silent. `kinds` is what its hello names. */
  const connect = async (machineId: string, answer: Answer, kinds: string[] = ['journey-run']) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    sockets.push(socket)
    socket.on('message', (data) => {
      const message = JSON.parse(String(data)) as { kind: string; requestId?: string }
      if (message.kind !== 'journey-run') return
      received.push(message)
      if (answer === undefined) return
      socket.send(JSON.stringify(answer.ok ? { v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: { journey: answer.journey } } : { v: 1, kind: 'reply', requestId: message.requestId, ok: false, error: { code: answer.code, message: answer.message } }))
    })
    await new Promise((resolve) => socket.once('open', resolve))
    socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId, agentVersion: '0', t3EnvironmentId: null, bootId: `boot-${machineId}`, lastSeq: 0, commandKinds: kinds }))
    socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [] }))
    for (let i = 0; i < 200 && !link.connected().includes(machineId); i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const journey = (id: string, body: unknown = { ref: REF, sha: SHA }) => fetch(`${base}/api/machines/${id}:journey`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  return { connect, journey, received }
}

const run = { ref: REF, sha: SHA, ok: true, detail: 'rows >= 1', ms: 120, buildMs: 50 }

describe('POST /api/machines/{id}:journey', () => {
  it('sends journey-run to the machine\'s agent and answers the run it replies with', async () => {
    const r = await rig()
    await r.connect('beta', { ok: true, journey: run })
    const res = await r.journey('beta')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(run)
    expect(r.received).toMatchObject([{ kind: 'journey-run', ref: REF, sha: SHA }])
  })

  it('answers 404 with the agent\'s detail for a journey the feature map at the sha does not hold', async () => {
    const r = await rig()
    await r.connect('beta', { ok: false, code: 'not-found', message: 'the feature map has no journey nope/none' })
    const res = await r.journey('beta', { ref: 'nope/none', sha: SHA })
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ message: 'the feature map has no journey nope/none' })
  })

  it('answers 400 for a ref or sha that is malformed and sends nothing', async () => {
    const r = await rig()
    await r.connect('beta', { ok: true, journey: run })
    expect((await r.journey('beta', { ref: REF, sha: 'main' })).status).toBe(400)
    expect((await r.journey('beta', { ref: '../etc/passwd', sha: SHA })).status).toBe(400)
    expect((await r.journey('beta', { ref: 'start-thread', sha: SHA })).status).toBe(400)
    expect(r.received).toEqual([])
  })

  it('answers 503 when the machine\'s agent is not connected', async () => {
    const r = await rig()
    expect((await r.journey('beta')).status).toBe(503)
  })

  it('answers 503 and sends nothing to an agent whose hello does not name journey-run', async () => {
    const r = await rig()
    await r.connect('beta', { ok: true, journey: run }, ['machine'])
    expect((await r.journey('beta')).status).toBe(503)
    expect(r.received).toEqual([])
  })

  it('answers 500 with the agent\'s message when the build or page read fails', async () => {
    const r = await rig()
    await r.connect('beta', { ok: false, code: 'internal', message: 'pnpm build failed' })
    const res = await r.journey('beta')
    expect(res.status).toBe(500)
    expect(await res.json()).toMatchObject({ message: expect.stringContaining('pnpm build failed') })
  })
})
