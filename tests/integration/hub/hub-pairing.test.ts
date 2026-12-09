// docketship#2346: the setup page's pairing code. `POST /api/setup-page:pair` issues a one-time code that expires after 15 minutes; `POST /pair/redeem` (no bearer token: the code is the credential) answers
// the hub's agent token once. A used, expired or unknown code is refused with a message that says how to get a new one. A machine that joins with the token appears in `GET /api/setup-page`.
import { afterEach, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { WebSocket } from 'ws'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { readSharedPrefs } from '../../../packages/hub/src/settings-services.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { decodePairingCode } from '../../../src/core/pairing-code.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const START = new Date('2026-11-12T12:00:00.000Z')
const MINUTE = 60_000

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  base: string
  port: number
  clock: { now: Date }
}

async function rig(options: { allowCommands?: boolean } = {}): Promise<Rig> {
  const shared = createMemoryStateStore()
  const state = createMemoryStateStore()
  const clock = { now: START }
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    github: createHubGithub({ store: state, repos: [] }),
    link,
    allowCommands: options.allowCommands !== false,
    rows: { now: () => clock.now, projects: () => [], machineLabel: (id) => id.toUpperCase() },
    settings: { readPrefs: () => readSharedPrefs(shared), host: 'alpha' },
    pairing: { now: () => clock.now },
  })
  const { server, base, port } = await listenHub(app)
  cleanups.push(async () => {
    link.close()
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  return { base, port, clock }
}

const pair = (r: Rig, body: unknown, headers: Record<string, string> = auth): Promise<Response> => fetch(`${r.base}/api/setup-page:pair`, { method: 'POST', headers, body: JSON.stringify(body) })
const redeem = (r: Rig, code: string): Promise<Response> => fetch(`${r.base}/pair/redeem`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })
const issue = async (r: Rig, hubUrl = 'https://hub.example.com'): Promise<{ code: string; expiresAt: string; command: string }> => {
  const res = await pair(r, { hubUrl })
  expect(res.status).toBe(200)
  return (await res.json()) as { code: string; expiresAt: string; command: string }
}

describe('POST /api/setup-page:pair', () => {
  it('issues a code that expires after 15 minutes and carries the hub URL', async () => {
    const r = await rig()
    const issued = await issue(r, 'https://alpha.tailnet-example.ts.net:8977')
    expect(issued.expiresAt).toBe('2026-11-12T12:15:00.000Z')
    expect(issued.command).toBe(`npx docketship join ${issued.code}`)
    expect(decodePairingCode(issued.code)).toMatchObject({ ok: true, hubUrl: 'https://alpha.tailnet-example.ts.net:8977' })
  })

  it('issues a different code each time', async () => {
    const r = await rig()
    expect((await issue(r)).code).not.toBe((await issue(r)).code)
  })

  it.each([['ftp://hub.example.com'], ['not a url'], ['']])('answers 400 for the hub URL %j', async (hubUrl) => {
    const r = await rig()
    expect((await pair(r, { hubUrl })).status).toBe(400)
  })

  it('answers 401 without the bearer token', async () => {
    const r = await rig()
    expect((await pair(r, { hubUrl: 'https://hub.example.com' }, { 'Content-Type': 'application/json' })).status).toBe(401)
  })

  it('answers 403 on a read-only hub', async () => {
    const r = await rig({ allowCommands: false })
    expect((await pair(r, { hubUrl: 'https://hub.example.com' })).status).toBe(403)
  })
})

describe('POST /pair/redeem', () => {
  it('answers a token of its own for a fresh code, with no bearer token on the request', async () => {
    const r = await rig()
    const res = await redeem(r, (await issue(r)).code)
    expect(res.status).toBe(200)
    const { hubToken } = (await res.json()) as { hubToken: string }
    expect(hubToken).not.toBe(TOKEN)
    expect(hubToken).not.toBe('')
  })

  it('works for a code issued for a LAN address, a tailnet name and public HTTPS', async () => {
    const r = await rig()
    for (const hubUrl of ['http://192.168.1.20:8977', 'https://alpha.tailnet-example.ts.net:8977', 'https://hub.example.com']) {
      expect((await redeem(r, (await issue(r, hubUrl)).code)).status).toBe(200)
    }
  })

  it('refuses a used code with 410 and says how to get a new one', async () => {
    const r = await rig()
    const { code } = await issue(r)
    await redeem(r, code)
    const res = await redeem(r, code)
    expect(res.status).toBe(410)
    const body = (await res.json()) as { reason: string; error: string }
    expect(body.reason).toBe('used')
    expect(body.error).toContain('already used')
    expect(body.error).toContain('Issue a code')
    expect(body.error).not.toContain('Add a machine')
  })

  it('refuses an expired code with 410 and says how to get a new one', async () => {
    const r = await rig()
    const { code } = await issue(r)
    r.clock.now = new Date(START.getTime() + 15 * MINUTE + 1)
    const res = await redeem(r, code)
    expect(res.status).toBe(410)
    const body = (await res.json()) as { reason: string; error: string }
    expect(body.reason).toBe('expired')
    expect(body.error).toContain('expired')
    expect(body.error).toContain('Issue a code')
    expect(body.error).not.toContain('Add a machine')
  })

  it('accepts a code in its last minute', async () => {
    const r = await rig()
    const { code } = await issue(r)
    r.clock.now = new Date(START.getTime() + 15 * MINUTE - 1)
    expect((await redeem(r, code)).status).toBe(200)
  })

  it('refuses a code the hub never issued with 404', async () => {
    const r = await rig()
    const other = await rig()
    const res = await redeem(r, (await issue(other)).code)
    expect(res.status).toBe(404)
    expect(((await res.json()) as { error: string }).error).toContain('Issue a code')
  })

  it('refuses a malformed code with 400', async () => {
    const r = await rig()
    expect((await redeem(r, 'nonsense')).status).toBe(400)
  })

  it('answers 403 on a read-only hub', async () => {
    const r = await rig({ allowCommands: false })
    expect((await redeem(r, 'dsp1.x.y')).status).toBe(403)
  })

  it('lets the joined machine appear on the setup page once its agent connects with the token', async () => {
    const r = await rig()
    const { hubToken } = (await (await redeem(r, (await issue(r)).code)).json()) as { hubToken: string }
    const socket = new WebSocket(`ws://127.0.0.1:${r.port}/agent-link`, { headers: { Authorization: `Bearer ${hubToken}` } })
    cleanups.push(() => socket.terminate())
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
    socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'old-laptop', agentVersion: '0', t3EnvironmentId: null, bootId: 'b', lastSeq: 0 }))
    let machines: Array<{ id: string; connected: boolean }> = []
    for (let i = 0; i < 50 && !machines.some((m) => m.id === 'old-laptop'); i++) {
      machines = ((await (await fetch(`${r.base}/api/setup-page`, { headers: auth })).json()) as { machines: typeof machines }).machines
      if (!machines.some((m) => m.id === 'old-laptop')) await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(machines).toContainEqual({ id: 'old-laptop', label: 'OLD-LAPTOP', connected: true })
  })
})
