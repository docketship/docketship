// #3298: each browser sign-in is a server-side session record the owner can list and revoke one at a time. See reqts/hub-page.md ("Browser sessions").
import { createHmac } from 'node:crypto'
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/index.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { hubLogin } from '../../helpers/hub-login.ts'

const TOKEN = 'hub-secret-token-for-tests'

const servers: Server[] = []
afterAll(() => Promise.all(servers.map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections() }))))

const start = async (stateStore = createMemoryStateStore(), now?: () => number) => {
  const app = createHubApp({ token: TOKEN, version: '1', stateStore, page: { script: async () => '', style: async () => '', buildId: 'b', ...(now === undefined ? {} : { now }) } })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return { base, stateStore }
}

/** Signs in the way the login form does; `headers` adds the browser's own (a user agent, the proxy's forwarded protocol). */
const login = async (base: string, headers: Record<string, string> = {}) => {
  const res = await hubLogin(base, TOKEN, headers)
  const cookies = res.headers.getSetCookie()
  const setCookie = cookies[0] ?? ''
  return { status: res.status, setCookie, cookies, cookie: setCookie.split(';')[0] ?? '' }
}

interface Listed { id: string; createdAt: string; lastSeenAt: string; userAgent: string; method: string; current: boolean }
const list = async (base: string, cookie: string): Promise<{ status: number; sessions: Listed[] }> => {
  const res = await fetch(`${base}/api/sessions`, { headers: { cookie } })
  return { status: res.status, sessions: res.status === 200 ? ((await res.json()) as { sessions: Listed[] }).sessions : [] }
}
const revoke = (base: string, cookie: string, id: string) => fetch(`${base}/api/sessions/${id}:revoke`, { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: '{}' })
const systemStatus = async (base: string, cookie: string): Promise<number> => (await fetch(`${base}/api/system`, { headers: { cookie } })).status

describe('browser sessions (#3298)', () => {
  it('creates one session per sign-in and lists it with its user agent, method and times', async () => {
    const { base } = await start(createMemoryStateStore(), () => Date.parse('2026-11-13T10:00:00Z'))
    const { cookie } = await login(base, { 'user-agent': 'Mozilla/5.0 (iPhone) Safari/604.1' })
    const { status, sessions } = await list(base, cookie)
    expect(status).toBe(200)
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({ userAgent: 'Mozilla/5.0 (iPhone) Safari/604.1', method: 'password', current: true, createdAt: '2026-11-13T10:00:00.000Z', lastSeenAt: '2026-11-13T10:00:00.000Z' })
    expect(sessions[0]?.id).toMatch(/^[0-9a-f]{64}$/)
  })

  it('lists every browser, marking only the asking one as current', async () => {
    const { base } = await start()
    const phone = await login(base, { 'user-agent': 'phone' })
    const laptop = await login(base, { 'user-agent': 'laptop' })
    const seen = (await list(base, phone.cookie)).sessions
    expect(seen.map((s) => [s.userAgent, s.current]).sort()).toEqual([['laptop', false], ['phone', true]])
    expect((await list(base, laptop.cookie)).sessions.find((s) => s.current)?.userAgent).toBe('laptop')
  })

  it('lists sessions for the bearer token too, with none marked current', async () => {
    const { base } = await start()
    await login(base)
    const res = await fetch(`${base}/api/sessions`, { headers: { authorization: `Bearer ${TOKEN}` } })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { sessions: Listed[] }).sessions.map((s) => s.current)).toEqual([false])
  })

  it('answers 401 to the revoked cookie and 200 to another session\'s cookie', async () => {
    const { base } = await start()
    const phone = await login(base, { 'user-agent': 'phone' })
    const laptop = await login(base, { 'user-agent': 'laptop' })
    const phoneId = (await list(base, laptop.cookie)).sessions.find((s) => s.userAgent === 'phone')?.id ?? ''
    const res = await revoke(base, laptop.cookie, phoneId)
    expect(res.status).toBe(200)
    expect(await systemStatus(base, phone.cookie)).toBe(401)
    expect(await systemStatus(base, laptop.cookie)).toBe(200)
    expect((await list(base, laptop.cookie)).sessions.map((s) => s.userAgent)).toEqual(['laptop'])
  })

  it('lets a session revoke itself, after which its cookie gets 401', async () => {
    const { base } = await start()
    const { cookie } = await login(base)
    const id = (await list(base, cookie)).sessions[0]?.id ?? ''
    expect((await revoke(base, cookie, id)).status).toBe(200)
    expect(await systemStatus(base, cookie)).toBe(401)
  })

  it('answers 404 for a session id that does not exist, and 403 for a revoke from another origin', async () => {
    const { base } = await start()
    const { cookie } = await login(base)
    expect((await revoke(base, cookie, 'f'.repeat(64))).status).toBe(404)
    const id = (await list(base, cookie)).sessions[0]?.id ?? ''
    const foreign = await fetch(`${base}/api/sessions/${id}:revoke`, { method: 'POST', headers: { cookie, origin: 'https://evil.example.com', 'content-type': 'application/json' }, body: '{}' })
    expect(foreign.status).toBe(403)
    expect(await systemStatus(base, cookie)).toBe(200)
  })

  it('sets a __Host- cookie holding a random id over HTTPS, and keeps only the id\'s digest in the store', async () => {
    const { base, stateStore } = await start()
    const { setCookie, cookies, cookie } = await login(base, { 'x-forwarded-proto': 'https' })
    expect(setCookie).toMatch(/^__Host-docketship_session=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=7776000; Secure$/)
    expect(setCookie).not.toMatch(/Domain=/i)
    expect(cookies[1]).toMatch(/^docketship_hub=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0; Secure$/)
    const id = cookie.split('=')[1] ?? ''
    const stored = await stateStore.getAllRecords('page-sessions')
    expect(Object.keys(stored)).toHaveLength(1)
    expect(Object.keys(stored)).not.toContain(id)
    expect(JSON.stringify(stored)).not.toContain(id)
  })

  it('sets the unprefixed docketship_session cookie over plain loopback http, where a __Host- cookie would be dropped', async () => {
    const { base } = await start()
    const { setCookie, cookie } = await login(base)
    expect(setCookie).toMatch(/^docketship_session=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=7776000$/)
    expect(await systemStatus(base, cookie)).toBe(200)
  })

  it('keeps a docketship_hub cookie signed before this change working until it expires', async () => {
    const store = createMemoryStateStore()
    await store.set('page:session-secret', 'a'.repeat(64))
    const expiresAt = Math.floor(Date.now() / 1000) + 3600
    const legacy = `docketship_hub=${expiresAt}.${createHmac('sha256', 'a'.repeat(64)).update(`docketship-hub-session-v2.${expiresAt}`).digest('hex')}`
    const { base } = await start(store)
    expect(await systemStatus(base, legacy)).toBe(200)
    expect((await list(base, legacy)).sessions).toEqual([])
  })

  it('ends every session and every legacy cookie with system:revoke, and a new sign-in works after', async () => {
    const { base } = await start()
    const first = await login(base)
    const second = await login(base)
    const res = await fetch(`${base}/api/system:revoke`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(200)
    expect(await systemStatus(base, first.cookie)).toBe(401)
    expect(await systemStatus(base, second.cookie)).toBe(401)
    expect(await systemStatus(base, (await login(base)).cookie)).toBe(200)
  })

  it('shares sessions through the store, so a restarted hub keeps them', async () => {
    const store = createMemoryStateStore()
    const { cookie } = await login((await start(store)).base)
    expect(await systemStatus((await start(store)).base, cookie)).toBe(200)
    expect(await systemStatus((await start(createMemoryStateStore())).base, cookie)).toBe(401)
  })

  it('refuses a session cookie past its 90 days and drops it from the list', async () => {
    let at = Date.parse('2026-11-13T10:00:00Z')
    const { base } = await start(createMemoryStateStore(), () => at)
    const { cookie } = await login(base)
    expect(await systemStatus(base, cookie)).toBe(200)
    at += 91 * 24 * 60 * 60 * 1000
    expect(await systemStatus(base, cookie)).toBe(401)
    const bearer = await fetch(`${base}/api/sessions`, { headers: { authorization: `Bearer ${TOKEN}` } })
    expect(((await bearer.json()) as { sessions: Listed[] }).sessions).toEqual([])
  })

  it('moves lastSeenAt when a session is used a minute after its last write, and not before', async () => {
    let at = Date.parse('2026-11-13T10:00:00Z')
    const { base } = await start(createMemoryStateStore(), () => at)
    const { cookie } = await login(base)
    at += 30_000
    await systemStatus(base, cookie)
    expect((await list(base, cookie)).sessions[0]?.lastSeenAt).toBe('2026-11-13T10:00:00.000Z')
    at += 60_000
    await systemStatus(base, cookie)
    expect((await list(base, cookie)).sessions[0]?.lastSeenAt).toBe('2026-11-13T10:01:30.000Z')
  })
})
