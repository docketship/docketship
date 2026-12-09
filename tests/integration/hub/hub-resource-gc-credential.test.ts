// A garbage collection stalls the hub's event loop (the last-resort one for tens of milliseconds), so `?gc=` on `GET /api/hub-resource/heap` needs a session or the shared bearer.
// A read-only API token and a write token still read the heap figures; they get 403 when they ask for a collection. A machine token never reaches the route (`auth-routes.ts` lists no `machine` on `hub-resource`).
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createMachineTokens, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createHeapReader } from '../../../packages/hub/src/hub-resource-live.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { hubLogin } from '../../helpers/hub-login.ts'

const SHARED = 'shared-hub-token'
const json = { 'Content-Type': 'application/json' }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function rig() {
  let plain = 0
  let lastResort = 0
  const heap = createHeapReader({ collectGarbage: async () => void (plain += 1), collectLastResort: async () => void (lastResort += 1), uptimeSeconds: () => 1, memory: () => ({ heapUsed: 1, heapTotal: 2, rss: 3 }) })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req', machineTokens: createMachineTokens(createMemoryStateStore()) })
  const app = createHubApp({ token: SHARED, version: '1', stateStore: createMemoryStateStore(), link, heap, page: { script: async () => '', style: async () => '', buildId: 'b' } })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    link.close()
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  const cookie = async (): Promise<string> => ((await hubLogin(base, SHARED)).headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const apiToken = async (scope: 'read' | 'write'): Promise<string> => {
    const res = await fetch(`${base}/api/api-tokens`, { method: 'POST', headers: { ...json, cookie: await cookie(), origin: base }, body: JSON.stringify({ name: `script-${scope}`, scope }) })
    expect(res.status).toBe(201)
    return ((await res.json()) as { token: string }).token
  }
  const machine = async (): Promise<string> => {
    const paired = await fetch(`${base}/api/setup-page:pair`, { method: 'POST', headers: { ...json, Authorization: `Bearer ${SHARED}` }, body: JSON.stringify({ hubUrl: 'https://hub.example.com' }) })
    const { code } = (await paired.json()) as { code: string }
    return ((await (await fetch(`${base}/pair/redeem`, { method: 'POST', headers: json, body: JSON.stringify({ code }) })).json()) as { hubToken: string }).hubToken
  }
  const get = (query: string, headers: Record<string, string>): Promise<Response> => fetch(`${base}/api/hub-resource/heap${query}`, { headers })
  return { get, cookie, apiToken, machine, collections: () => ({ plain, lastResort }) }
}

describe('GET /api/hub-resource/heap?gc= by credential', () => {
  it('answers a read token and a write token the figures with no gc, and a machine token 403 as before', async () => {
    const r = await rig()
    const machine = await r.machine()
    expect((await r.get('', { Authorization: `Bearer ${machine}` })).status).toBe(403)
    for (const token of [await r.apiToken('read'), await r.apiToken('write')]) {
      expect((await r.get('', { Authorization: `Bearer ${token}` })).status).toBe(200)
      expect((await r.get('?gc=false', { Authorization: `Bearer ${token}` })).status).toBe(200)
    }
    expect(r.collections()).toEqual({ plain: 0, lastResort: 0 })
  })

  it('answers a read token and a write token 403 for gc=true and gc=last-resort, and collects nothing', async () => {
    const r = await rig()
    for (const token of [await r.apiToken('read'), await r.apiToken('write')]) {
      expect((await r.get('?gc=true', { Authorization: `Bearer ${token}` })).status).toBe(403)
      expect((await r.get('?gc=last-resort', { Authorization: `Bearer ${token}` })).status).toBe(403)
    }
    expect(r.collections()).toEqual({ plain: 0, lastResort: 0 })
  })

  it('collects for the shared bearer and for a session cookie', async () => {
    const r = await rig()
    expect((await r.get('?gc=true', { Authorization: `Bearer ${SHARED}` })).status).toBe(200)
    expect((await r.get('?gc=last-resort', { cookie: await r.cookie() })).status).toBe(200)
    expect(r.collections()).toEqual({ plain: 1, lastResort: 1 })
  })
})
