// #3302: the hub serves its OpenAPI spec at `GET /api/openapi.json` and a Swagger UI page at `GET /api/docs`. Both need a session, a named API token or the shared bearer.
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMachineTokens, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { hubLogin } from '../../helpers/hub-login.ts'
import { listenHub } from '../../helpers/hub-listen.js'

const SHARED = 'shared-hub-token'
const VERSION = '7.8.9'
const json = { 'Content-Type': 'application/json' }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  base: string
  session(): Promise<string>
  machine(): Promise<string>
  apiToken(scope: 'read' | 'write', cookie: string): Promise<string>
}

async function rig(): Promise<Rig> {
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req', machineTokens: createMachineTokens(createMemoryStateStore()) })
  const app = createHubApp({
    token: SHARED,
    version: VERSION,
    stateStore: createMemoryStateStore(),
    github: createHubGithub({ store: createMemoryStateStore(), repos: ['acme/app'], now: () => 1_000_000 }),
    link,
    rows: { now: () => new Date('2026-11-12T12:00:00.000Z'), projects: () => [], machineLabel: (id) => id },
    page: { script: async () => '', style: async () => '', buildId: 'b' },
  })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    link.close()
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  return {
    base,
    async session() {
      const res = await hubLogin(base, SHARED)
      return (res.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
    },
    async machine() {
      const paired = await fetch(`${base}/api/setup-page:pair`, { method: 'POST', headers: { ...json, Authorization: `Bearer ${SHARED}` }, body: JSON.stringify({ hubUrl: 'https://hub.example.com' }) })
      const { code } = (await paired.json()) as { code: string }
      const res = await fetch(`${base}/pair/redeem`, { method: 'POST', headers: json, body: JSON.stringify({ code }) })
      return ((await res.json()) as { hubToken: string }).hubToken
    },
    async apiToken(scope, cookie) {
      const res = await fetch(`${base}/api/api-tokens`, { method: 'POST', headers: { ...json, cookie, origin: base }, body: JSON.stringify({ name: `docs-${scope}`, scope }) })
      expect(res.status).toBe(201)
      return ((await res.json()) as { token: string }).token
    },
  }
}

describe('GET /api/docs', () => {
  it('answers a session with an HTML page that loads /api/openapi.json', async () => {
    const r = await rig()
    const res = await fetch(`${r.base}/api/docs`, { headers: { cookie: await r.session() } })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    const html = await res.text()
    expect(html).toContain('/api/openapi.json')
    expect(html).toContain('SwaggerUIBundle')
  })

  it('answers 401 with no credentials', async () => {
    const r = await rig()
    expect((await fetch(`${r.base}/api/docs`)).status).toBe(401)
  })

  it('answers 401 to a wrong bearer, and 403 to a machine token', async () => {
    const r = await rig()
    expect((await fetch(`${r.base}/api/docs`, { headers: { Authorization: 'Bearer nope' } })).status).toBe(401)
    expect((await fetch(`${r.base}/api/docs`, { headers: { Authorization: `Bearer ${await r.machine()}` } })).status).toBe(403)
  })

  it('serves the bundled Swagger UI script and stylesheet from the hub, with no CDN reference', async () => {
    const r = await rig()
    const cookie = await r.session()
    const html = await (await fetch(`${r.base}/api/docs`, { headers: { cookie } })).text()
    expect(html).not.toMatch(/https?:\/\/(?!hub\.invalid)[a-z0-9.-]+\//i)
    const script = await fetch(`${r.base}/api/docs/swagger-ui-bundle.js`, { headers: { cookie } })
    expect(script.status).toBe(200)
    expect(script.headers.get('content-type')).toContain('javascript')
    const style = await fetch(`${r.base}/api/docs/swagger-ui.css`, { headers: { cookie } })
    expect(style.status).toBe(200)
    expect(style.headers.get('content-type')).toContain('text/css')
    expect((await fetch(`${r.base}/api/docs/swagger-ui-bundle.js`)).status).toBe(401)
  })

  it('answers 404 for a file Swagger UI does not ship, and for a path that climbs out of its folder', async () => {
    const r = await rig()
    const cookie = await r.session()
    expect((await fetch(`${r.base}/api/docs/nope.js`, { headers: { cookie } })).status).toBe(404)
    expect((await fetch(`${r.base}/api/docs/..%2Fpackage.json`, { headers: { cookie } })).status).toBe(404)
  })
})

describe('GET /api/openapi.json', () => {
  it('answers a session, a read token and the shared bearer with the 3.1 document carrying this hub\'s version', async () => {
    const r = await rig()
    const cookie = await r.session()
    const read = await r.apiToken('read', cookie)
    for (const headers of [{ cookie }, { Authorization: `Bearer ${read}` }, { Authorization: `Bearer ${SHARED}` }] as Array<Record<string, string>>) {
      const res = await fetch(`${r.base}/api/openapi.json`, { headers })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('application/json')
      const spec = (await res.json()) as { openapi: string; info: { version: string }; paths: Record<string, unknown> }
      expect(spec.openapi).toBe('3.1.0')
      expect(spec.info.version).toBe(VERSION)
      expect(Object.keys(spec.paths)).toContain('/api/openapi.json')
    }
  })

  it('answers 401 with no credentials and 403 to a machine token', async () => {
    const r = await rig()
    expect((await fetch(`${r.base}/api/openapi.json`)).status).toBe(401)
    expect((await fetch(`${r.base}/api/openapi.json`, { headers: { Authorization: `Bearer ${await r.machine()}` } })).status).toBe(403)
  })
})
