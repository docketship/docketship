// #2113: the page runs on the bridge's origin and reads the hub on another, so the hub answers CORS for the configured tailnet origins.
// The preflight carries no bearer token, so it is answered before the bearer middleware.
import type { Server } from 'node:http'
import { io } from 'socket.io-client'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/index.ts'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const ALLOWED = 'https://beta.tailnet-example.ts.net:8974'
const ALSO_ALLOWED = 'https://alpha.tailnet-example.ts.net:8974'
const OTHER = 'https://evil.example.com'

const servers: Server[] = []
afterAll(() => Promise.all(servers.map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections() }))))

const start = async () => {
  const app = createHubApp({ token: TOKEN, version: '1', corsOrigins: [ALLOWED, ALSO_ALLOWED] })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return base
}
const preflight = (base: string, origin: string) =>
  fetch(`${base}/api/rows`, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } })

const socketFrom = (base: string, origin: string | undefined, token = TOKEN) =>
  new Promise<'connected' | { message: string; code: unknown }>((resolve) => {
    const socket = io(base, { auth: { token }, reconnection: false, timeout: 1500, transports: ['websocket'], ...(origin === undefined ? {} : { extraHeaders: { origin } }) })
    socket.once('connect', () => { socket.disconnect(); resolve('connected') })
    socket.once('connect_error', (error: Error & { data?: { code?: unknown } }) => { socket.disconnect(); resolve({ message: error.message, code: error.data?.code }) })
  })

describe('hub socket origin (#2113)', () => {
  it('connects a socket from an allowed origin and one with no Origin header (a node client)', async () => {
    const base = await start()
    expect(await socketFrom(base, ALLOWED)).toBe('connected')
    expect(await socketFrom(base, undefined)).toBe('connected')
  })

  it('refuses a socket from another origin even with the right token, with a 403 code', async () => {
    const result = await socketFrom(await start(), OTHER)
    expect(result).not.toBe('connected')
    expect(result).toMatchObject({ code: 403 })
  })

  it('answers a wrong token with a 401 code', async () => {
    expect(await socketFrom(await start(), ALLOWED, 'wrong')).toMatchObject({ code: 401 })
  })
})

describe('hub CORS (#2113)', () => {
  it.each([ALLOWED, ALSO_ALLOWED])('answers a preflight from %s with its origin and the authorization header, without a token', async (origin) => {
    const res = await preflight(await start(), origin)
    expect(res.status).toBeLessThan(300)
    expect(res.headers.get('access-control-allow-origin')).toBe(origin)
    expect(res.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('authorization')
    expect(res.headers.get('access-control-allow-methods')).toContain('GET')
    // #2233: the page's row actions POST to rows/{id}:<verb>, seen is a PATCH, and order is a PUT.
    expect(res.headers.get('access-control-allow-methods')).toContain('POST')
    expect(res.headers.get('access-control-allow-methods')).toContain('PUT')
    expect(res.headers.get('access-control-allow-methods')).toContain('PATCH')
  })

  it('gives a preflight from another origin no allow-origin header', async () => {
    const res = await preflight(await start(), OTHER)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('adds the allow-origin header to a bearer-authenticated GET from an allowed origin and not from another', async () => {
    const base = await start()
    const headers = (origin: string) => ({ authorization: `Bearer ${TOKEN}`, origin })
    expect((await fetch(`${base}/api/system`, { headers: headers(ALLOWED) })).headers.get('access-control-allow-origin')).toBe(ALLOWED)
    expect((await fetch(`${base}/api/system`, { headers: headers(OTHER) })).headers.get('access-control-allow-origin')).toBeNull()
  })

  // docketship#5139: the page reads this header across origins to tell an updating branch from a merge.
  it('exposes x-merge-updating to an allowed origin', async () => {
    const res = await fetch(`${await start()}/api/system`, { headers: { authorization: `Bearer ${TOKEN}`, origin: ALLOWED } })
    expect(res.headers.get('access-control-expose-headers')?.toLowerCase()).toContain('x-merge-updating')
  })

  it('still answers a GET without a token 401', async () => {
    expect((await fetch(`${await start()}/api/rows`, { headers: { origin: ALLOWED } })).status).toBe(401)
  })
})
