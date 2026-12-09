// docketship#3154: a pairing code redeems to a token that belongs to one machine, and `POST /api/machines/{id}:revoke` cuts that machine off without touching the others.
// The hub's shared token still opens the agent link for a machine that joined by hand.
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

/** A hub whose per-machine tokens live in `tokenStore`, so a second rig over the same store models a hub restart. */
async function rig(options: { allowCommands?: boolean; tokenStore?: ReturnType<typeof createMemoryStateStore> } = {}): Promise<Rig> {
  const shared = createMemoryStateStore()
  const state = createMemoryStateStore()
  const link = createAgentLink({
    store: createMemoryThreadStore(),
    timeoutMs: 1000,
    log: () => undefined,
    newId: () => 'req',
    machineTokens: createMachineTokens(options.tokenStore ?? createMemoryStateStore()),
  })
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    github: createHubGithub({ store: state, repos: [] }),
    link,
    allowCommands: options.allowCommands !== false,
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

const join = async (r: Rig): Promise<string> => {
  const paired = await fetch(`${r.base}/api/setup-page:pair`, { method: 'POST', headers: auth, body: JSON.stringify({ hubUrl: 'https://hub.example.com' }) })
  const { code } = (await paired.json()) as { code: string }
  const res = await fetch(`${r.base}/pair/redeem`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })
  expect(res.status).toBe(200)
  return ((await res.json()) as { hubToken: string }).hubToken
}

type Handshake = { opened: WebSocket } | { refused: number }

const handshake = (r: Rig, token: string): Promise<Handshake> =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${r.port}/agent-link`, { headers: { Authorization: `Bearer ${token}` } })
    cleanups.push(() => socket.terminate())
    socket.once('open', () => resolve({ opened: socket }))
    socket.once('unexpected-response', (_req, res) => resolve({ refused: res.statusCode ?? 0 }))
    socket.once('error', (error) => (/401|403/.test(error.message) ? resolve({ refused: 401 }) : reject(error)))
  })

const hello = (socket: WebSocket, machineId: string): void =>
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId, agentVersion: '0', t3EnvironmentId: null, bootId: `boot-${machineId}`, lastSeq: 0 }))

const connect = async (r: Rig, token: string, machineId: string): Promise<WebSocket> => {
  const result = await handshake(r, token)
  if (!('opened' in result)) throw new Error(`handshake refused with ${result.refused}`)
  hello(result.opened, machineId)
  await waitFor(async () => (await machines(r)).some((m) => m.id === machineId && m.connected))
  return result.opened
}

const machines = async (r: Rig): Promise<Array<{ id: string; connected: boolean }>> =>
  ((await (await fetch(`${r.base}/api/setup-page`, { headers: auth })).json()) as { machines: Array<{ id: string; connected: boolean }> }).machines

const waitFor = async (check: () => Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('condition not met within 2 s')
}

const closed = (socket: WebSocket): Promise<void> => new Promise((resolve) => (socket.readyState === WebSocket.CLOSED ? resolve() : socket.once('close', () => resolve())))

const status = async (r: Rig, machineId: string): Promise<{ machineId: string; connected: boolean; tokens: number }> =>
  (await (await fetch(`${r.base}/api/machines/${machineId}`, { headers: auth })).json()) as { machineId: string; connected: boolean; tokens: number }

const revoke = (r: Rig, machineId: string, headers: Record<string, string> = auth): Promise<Response> => fetch(`${r.base}/api/machines/${machineId}:revoke`, { method: 'POST', headers, body: '{}' })

describe('a pairing code redeems to a token that belongs to one machine', () => {
  it('answers a token that is not the hub shared token, and the agent link accepts it', async () => {
    const r = await rig()
    const token = await join(r)
    expect(token).not.toBe(TOKEN)
    expect(token.length).toBeGreaterThanOrEqual(32)
    const socket = await connect(r, token, 'laptop')
    expect(socket.readyState).toBe(WebSocket.OPEN)
  })

  it('answers a different token for each code', async () => {
    const r = await rig()
    expect(await join(r)).not.toBe(await join(r))
  })

  it('still opens the agent link for the hub shared token', async () => {
    const r = await rig()
    const socket = await connect(r, TOKEN, 'hand-joined')
    expect(socket.readyState).toBe(WebSocket.OPEN)
  })

  it('accepts the token as the bearer of /api, so the joined machine\'s CLIs reach the hub, until the machine is revoked', async () => {
    const r = await rig()
    const token = await join(r)
    // #3300: `/api/system` is a route a machine token reaches; `/api/setup-page` is the page's and answers a machine token 403.
    const read = (): Promise<Response> => fetch(`${r.base}/api/system`, { headers: { Authorization: `Bearer ${token}` } })
    await connect(r, token, 'laptop')
    expect((await read()).status).toBe(200)
    expect((await revoke(r, 'laptop')).status).toBe(200)
    expect((await read()).status).toBe(401)
  })

  it('refuses a token the hub never issued with 401', async () => {
    const r = await rig()
    expect(await handshake(r, 'not-a-token')).toEqual({ refused: 401 })
    expect((await fetch(`${r.base}/api/setup-page`, { headers: { Authorization: 'Bearer not-a-token' } })).status).toBe(401)
  })

  it('binds a token to the first machine that connects with it and closes a socket that claims another machine', async () => {
    const r = await rig()
    const token = await join(r)
    const first = await connect(r, token, 'laptop')
    const second = await handshake(r, token)
    if (!('opened' in second)) throw new Error('the second handshake should open before the hello')
    hello(second.opened, 'desktop')
    await closed(second.opened)
    expect(first.readyState).toBe(WebSocket.OPEN)
    expect((await machines(r)).map((m) => m.id)).not.toContain('desktop')
  })

  it('keeps the token across a hub restart', async () => {
    const tokenStore = createMemoryStateStore()
    const before = await rig({ tokenStore })
    const token = await join(before)
    await connect(before, token, 'laptop')
    const after = await rig({ tokenStore })
    expect('opened' in (await handshake(after, token))).toBe(true)
  })

  it('stores a digest of the token, never the token', async () => {
    const tokenStore = createMemoryStateStore()
    const r = await rig({ tokenStore })
    const token = await join(r)
    const records = await tokenStore.getAllRecords('machine-tokens')
    expect(Object.keys(records)).toHaveLength(1)
    expect(JSON.stringify(records)).not.toContain(token)
  })
})

describe('POST /api/machines/{id}:revoke', () => {
  it('ends that machine\'s connection, fails its token at the next handshake, and leaves the other machines connected', async () => {
    const r = await rig()
    const laptopToken = await join(r)
    const desktopToken = await join(r)
    const laptop = await connect(r, laptopToken, 'laptop')
    const desktop = await connect(r, desktopToken, 'desktop')

    const res = await revoke(r, 'laptop')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ machineId: 'laptop', tokens: 1, disconnected: true })

    await closed(laptop)
    expect(await handshake(r, laptopToken)).toEqual({ refused: 401 })
    expect(desktop.readyState).toBe(WebSocket.OPEN)
    // The revoked machine holds no token and no connection, so the hub no longer knows it.
    await waitFor(async () => (await fetch(`${r.base}/api/machines/laptop`, { headers: auth })).status === 404)
    expect(await status(r, 'desktop')).toEqual({ machineId: 'desktop', connected: true, tokens: 1 })
    expect('opened' in (await handshake(r, desktopToken))).toBe(true)
  })

  it('keeps the revocation across a hub restart', async () => {
    const tokenStore = createMemoryStateStore()
    const before = await rig({ tokenStore })
    const token = await join(before)
    await connect(before, token, 'laptop')
    expect((await revoke(before, 'laptop')).status).toBe(200)
    const after = await rig({ tokenStore })
    expect(await handshake(after, token)).toEqual({ refused: 401 })
  })

  it('answers 404 for a machine with no token and no connection', async () => {
    const r = await rig()
    expect((await revoke(r, 'ghost')).status).toBe(404)
  })

  it('answers 401 without the bearer token', async () => {
    const r = await rig()
    expect((await revoke(r, 'laptop', { 'Content-Type': 'application/json' })).status).toBe(401)
  })

  it('answers 403 on a read-only hub', async () => {
    const r = await rig({ allowCommands: false })
    expect((await revoke(r, 'laptop')).status).toBe(403)
  })
})
