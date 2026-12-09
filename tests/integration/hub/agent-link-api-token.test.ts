// docketship#3: `/agent-link` accepts a named `write` API token next to the shared hub token and refuses a `read` token or a revoked one;
// revoking a token ends the sockets opened with it and leaves other machines connected. `POST /pair/redeem` with a `machineName` mints a
// named `write` token called after that machine.
import { afterEach, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { WebSocket } from 'ws'
import { createAgentLink, createHubApp, createHubGithub, createMachineTokens, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { readSharedPrefs } from '../../../packages/hub/src/settings-services.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'shared-hub-token'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  base: string
  port: number
}

async function rig(): Promise<Rig> {
  const shared = createMemoryStateStore()
  const state = createMemoryStateStore()
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req', machineTokens: createMachineTokens(createMemoryStateStore()) })
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    github: createHubGithub({ store: state, repos: [] }),
    link,
    allowCommands: true,
    rows: { now: () => new Date('2026-11-12T12:00:00.000Z'), projects: () => [], machineLabel: (id) => id.toUpperCase() },
    settings: { readPrefs: () => readSharedPrefs(shared), host: 'alpha' },
  })
  const { server, base, port } = await listenHub(app)
  cleanups.push(async () => {
    link.close()
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  return { base, port }
}

interface Minted {
  id: string
  token: string
  name: string
  scope: string
}

const mint = async (r: Rig, name: string, scope: 'read' | 'write'): Promise<Minted> => {
  const res = await fetch(`${r.base}/api/api-tokens`, { method: 'POST', headers: auth, body: JSON.stringify({ name, scope }) })
  expect(res.status).toBe(201)
  return (await res.json()) as Minted
}

const revokeToken = (r: Rig, id: string): Promise<Response> => fetch(`${r.base}/api/api-tokens/${id}:revoke`, { method: 'POST', headers: auth, body: '{}' })

type Handshake = { opened: WebSocket } | { refused: number }

const handshake = (r: Rig, token: string): Promise<Handshake> =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${r.port}/agent-link`, { headers: { Authorization: `Bearer ${token}` } })
    cleanups.push(() => socket.terminate())
    socket.once('open', () => resolve({ opened: socket }))
    socket.once('unexpected-response', (_req, res) => resolve({ refused: res.statusCode ?? 0 }))
    socket.once('error', (error) => (/401|403/.test(error.message) ? resolve({ refused: 401 }) : reject(error)))
  })

const waitFor = async (check: () => Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('condition not met within 2 s')
}

const machines = async (r: Rig): Promise<Array<{ id: string; connected: boolean }>> =>
  ((await (await fetch(`${r.base}/api/setup-page`, { headers: auth })).json()) as { machines: Array<{ id: string; connected: boolean }> }).machines

const connect = async (r: Rig, token: string, machineId: string): Promise<WebSocket> => {
  const result = await handshake(r, token)
  if (!('opened' in result)) throw new Error(`handshake refused with ${result.refused}`)
  result.opened.send(JSON.stringify({ v: 1, kind: 'hello', machineId, agentVersion: '0', t3EnvironmentId: null, bootId: `boot-${machineId}`, lastSeq: 0 }))
  await waitFor(async () => (await machines(r)).some((m) => m.id === machineId && m.connected))
  return result.opened
}

const closed = (socket: WebSocket): Promise<void> => new Promise((resolve) => (socket.readyState === WebSocket.CLOSED ? resolve() : socket.once('close', () => resolve())))

describe('/agent-link with a named API token', () => {
  it('accepts a write token and the machine shows as connected', async () => {
    const r = await rig()
    const { token } = await mint(r, 'mac-mini', 'write')
    const socket = await connect(r, token, 'mac-mini')
    expect(socket.readyState).toBe(WebSocket.OPEN)
  })

  it('refuses a read token with 401', async () => {
    const r = await rig()
    const { token } = await mint(r, 'viewer', 'read')
    expect(await handshake(r, token)).toEqual({ refused: 401 })
  })

  it('refuses a revoked token at the next handshake and ends the sockets opened with it, leaving other machines connected', async () => {
    const r = await rig()
    const laptop = await mint(r, 'laptop', 'write')
    const desktop = await mint(r, 'desktop', 'write')
    const laptopSocket = await connect(r, laptop.token, 'laptop')
    const desktopSocket = await connect(r, desktop.token, 'desktop')
    expect((await revokeToken(r, laptop.id)).status).toBe(200)
    await closed(laptopSocket)
    expect(await handshake(r, laptop.token)).toEqual({ refused: 401 })
    expect(desktopSocket.readyState).toBe(WebSocket.OPEN)
    expect('opened' in (await handshake(r, desktop.token))).toBe(true)
  })

  it('still opens for the shared hub token', async () => {
    const r = await rig()
    expect((await connect(r, TOKEN, 'hand-joined')).readyState).toBe(WebSocket.OPEN)
  })
})

describe('POST /pair/redeem with a machineName', () => {
  const redeem = async (r: Rig, body: Record<string, unknown>): Promise<Response> => {
    const paired = await fetch(`${r.base}/api/setup-page:pair`, { method: 'POST', headers: auth, body: JSON.stringify({ hubUrl: 'https://hub.example.com' }) })
    const { code } = (await paired.json()) as { code: string }
    return fetch(`${r.base}/pair/redeem`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, ...body }) })
  }

  it('answers a named write token called after the machine, listed in Settings, that opens the agent link and /api until revoked', async () => {
    const r = await rig()
    const res = await redeem(r, { machineName: 'mac-mini' })
    expect(res.status).toBe(200)
    const { apiToken } = (await res.json()) as { apiToken: string }
    expect(apiToken).not.toBe(TOKEN)
    const listed = (await (await fetch(`${r.base}/api/api-tokens`, { headers: auth })).json()) as { tokens: Array<{ id: string; name: string; scope: string }> }
    expect(listed.tokens).toMatchObject([{ name: 'mac-mini', scope: 'write' }])
    const socket = await connect(r, apiToken, 'mac-mini')
    expect((await fetch(`${r.base}/api/system`, { headers: { Authorization: `Bearer ${apiToken}` } })).status).toBe(200)
    expect((await revokeToken(r, listed.tokens[0]?.id ?? '')).status).toBe(200)
    await closed(socket)
    expect(await handshake(r, apiToken)).toEqual({ refused: 401 })
    expect((await fetch(`${r.base}/api/system`, { headers: { Authorization: `Bearer ${apiToken}` } })).status).toBe(401)
  })

  it('answers the old per-machine hubToken when the client names no machine', async () => {
    const r = await rig()
    const body = (await (await redeem(r, {})).json()) as { hubToken?: string; apiToken?: string }
    expect(typeof body.hubToken).toBe('string')
    expect(body.apiToken).toBeUndefined()
  })
})
