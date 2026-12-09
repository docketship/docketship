// #3299: the owner signs in with a passkey, or a password as the fallback. A passkey is checked against the hub's configured origin (`hub.origin`), never against the request's Host.
import { request, type Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/index.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { createSoftwareAuthenticator } from '../../helpers/software-authenticator.ts'

const TOKEN = 'hub-secret-token-for-tests'
const HUB_ORIGIN = 'https://hub-mac.tailnet-example.ts.net:8977'
const RP_ID = 'hub-mac.tailnet-example.ts.net'
const PASSWORD = 'correct horse battery staple'

const servers: Server[] = []
afterAll(() => Promise.all(servers.map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections() }))))

interface StartOptions {
  origin?: string | undefined
  stateStore?: ReturnType<typeof createMemoryStateStore>
  now?: () => number
}

/** `start({ origin: undefined })` is a hub with no `hub.origin`; leaving `origin` out sets `HUB_ORIGIN`. */
const start = async (options: StartOptions = {}) => {
  const { stateStore, now } = options
  const origin = 'origin' in options ? options.origin : HUB_ORIGIN
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    ...(stateStore === undefined ? {} : { stateStore }),
    page: { script: async () => '', style: async () => '', buildId: 'b', ...(origin === undefined ? {} : { origin }), ...(now === undefined ? {} : { now }) },
  })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return base
}

const bearer = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
const post = (base: string, path: string, body: unknown, headers: Record<string, string> = { 'content-type': 'application/json', origin: base }) =>
  fetch(`${base}${path}`, { method: 'POST', redirect: 'manual', headers, body: JSON.stringify(body) })

/** Registers `authenticator` as the owner's passkey the way Settings does: options, then the authenticator's answer, both with the bearer token. */
const registerPasskey = async (base: string, authenticator: ReturnType<typeof createSoftwareAuthenticator>, origin = HUB_ORIGIN): Promise<Response> => {
  const options = (await (await post(base, '/account/passkey/options', {}, bearer)).json()) as { challenge: string }
  return post(base, '/account/passkey', { response: authenticator.register(options, origin) }, bearer)
}

/** Signs in with a passkey the way the login page does and returns the answer. */
const passkeyLogin = async (base: string, authenticator: ReturnType<typeof createSoftwareAuthenticator>, origin = HUB_ORIGIN): Promise<Response> => {
  const options = (await (await post(base, '/login/passkey/options', {})).json()) as { challenge: string }
  return post(base, '/login/passkey', { response: authenticator.assert(options, origin) })
}

const cookieOf = (res: Response): string => res.headers.get('set-cookie')?.split(';')[0] ?? ''

const passwordLogin = (base: string, password: string) =>
  fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ password }) })

const setPassword = (base: string, password = PASSWORD) => post(base, '/account/password', { password }, bearer)

describe('passkey sign-in (#3299)', () => {
  it('signs in with a passkey registered at hub.origin and sets a session cookie that GET /api/rows accepts', async () => {
    const base = await start()
    const phone = createSoftwareAuthenticator(RP_ID)
    expect((await registerPasskey(base, phone)).status).toBe(201)
    const res = await passkeyLogin(base, phone)
    expect(res.status).toBe(200)
    const cookie = cookieOf(res)
    expect(cookie).toMatch(/^docketship_session=[0-9a-f]{64}$/)
    expect(res.headers.get('set-cookie')).toMatch(/HttpOnly/i)
    const rows = await fetch(`${base}/api/rows`, { headers: { cookie } })
    expect(rows.status).toBe(200)
    const sessions = (await (await fetch(`${base}/api/sessions`, { headers: { cookie } })).json()) as { sessions: { method: string; current: boolean }[] }
    expect(sessions.sessions.map((s) => [s.method, s.current])).toEqual([['passkey', true]])
  })

  it('answers 401 and sets no cookie when the assertion was made for an origin other than hub.origin', async () => {
    const base = await start()
    const phone = createSoftwareAuthenticator(RP_ID)
    await registerPasskey(base, phone)
    const res = await passkeyLogin(base, phone, 'https://evil.example')
    expect(res.status).toBe(401)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect((await fetch(`${base}/api/rows`, { headers: { cookie: cookieOf(res) } })).status).toBe(401)
  })

  it('answers 401 for an assertion by an authenticator the hub never registered', async () => {
    const base = await start()
    await registerPasskey(base, createSoftwareAuthenticator(RP_ID))
    expect((await passkeyLogin(base, createSoftwareAuthenticator(RP_ID))).status).toBe(401)
  })

  it('accepts each assertion once: a replay of the same signed answer is 401', async () => {
    const base = await start()
    const phone = createSoftwareAuthenticator(RP_ID)
    await registerPasskey(base, phone)
    const options = (await (await post(base, '/login/passkey/options', {})).json()) as { challenge: string }
    const response = phone.assert(options, HUB_ORIGIN)
    expect((await post(base, '/login/passkey', { response })).status).toBe(200)
    expect((await post(base, '/login/passkey', { response })).status).toBe(401)
  })

  it('refuses to register a passkey whose attestation names another origin', async () => {
    const base = await start()
    expect((await registerPasskey(base, createSoftwareAuthenticator(RP_ID), 'https://evil.example')).status).toBe(400)
  })

  it('refuses to register a passkey with no bearer token and no session', async () => {
    const base = await start()
    expect((await post(base, '/account/passkey/options', {})).status).toBe(401)
    expect((await post(base, '/account/passkey', { response: {} })).status).toBe(401)
  })

  it('serves no passkey route until hub.origin is configured, and the password still signs in', async () => {
    const base = await start({ origin: undefined })
    expect((await post(base, '/login/passkey/options', {})).status).toBe(404)
    expect((await post(base, '/account/passkey/options', {}, bearer)).status).toBe(404)
    expect((await setPassword(base)).status).toBe(204)
    expect((await passwordLogin(base, PASSWORD)).status).toBe(303)
  })

  it('keeps a registered passkey across a hub restart', async () => {
    const stateStore = createMemoryStateStore()
    const phone = createSoftwareAuthenticator(RP_ID)
    await registerPasskey(await start({ stateStore }), phone)
    expect((await passkeyLogin(await start({ stateStore }), phone)).status).toBe(200)
  })
})

describe('password sign-in (#3299)', () => {
  it('signs in with the password the owner set, as a method `password` session', async () => {
    const base = await start()
    expect((await setPassword(base)).status).toBe(204)
    const res = await passwordLogin(base, PASSWORD)
    expect(res.status).toBe(303)
    const cookie = cookieOf(res)
    expect((await fetch(`${base}/api/rows`, { headers: { cookie } })).status).toBe(200)
    const sessions = (await (await fetch(`${base}/api/sessions`, { headers: { cookie } })).json()) as { sessions: { method: string }[] }
    expect(sessions.sessions.map((s) => s.method)).toEqual(['password'])
  })

  it('stores a hash, not the password', async () => {
    const stateStore = createMemoryStateStore()
    await setPassword(await start({ stateStore }))
    const stored = await stateStore.get('page:password')
    expect(typeof stored).toBe('string')
    expect(String(stored)).toMatch(/^scrypt\$/)
    expect(String(stored)).not.toContain(PASSWORD)
  })

  it('answers 401 with no cookie for a wrong password, and 429 for the eleventh failure inside a minute', async () => {
    let at = 1_000_000
    const base = await start({ now: () => at })
    await setPassword(base)
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const res = await passwordLogin(base, 'wrong password here')
      expect(res.status, `failure ${attempt}`).toBe(401)
      expect(res.headers.get('set-cookie')).toBeNull()
    }
    expect((await passwordLogin(base, 'wrong password here')).status).toBe(429)
    // The right password is refused too while the address is blocked, then works once the minute ends.
    expect((await passwordLogin(base, PASSWORD)).status).toBe(429)
    at += 61_000
    expect((await passwordLogin(base, PASSWORD)).status).toBe(303)
  })

  it('counts failed passkey sign-ins against the same limit', async () => {
    let at = 1_000_000
    const base = await start({ now: () => at })
    const stranger = createSoftwareAuthenticator(RP_ID)
    await registerPasskey(base, createSoftwareAuthenticator(RP_ID))
    for (let attempt = 1; attempt <= 10; attempt += 1) expect((await passkeyLogin(base, stranger)).status).toBe(401)
    expect((await passwordLogin(base, 'anything at all')).status).toBe(429)
  })

  it('refuses a password shorter than 12 characters and a password with no credential', async () => {
    const base = await start()
    expect((await setPassword(base, 'short')).status).toBe(400)
    expect((await post(base, '/account/password', { password: PASSWORD })).status).toBe(401)
  })

  it('refuses a password sign-in from a foreign Origin', async () => {
    const base = await start()
    await setPassword(base)
    const res = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' }, body: new URLSearchParams({ password: PASSWORD }) })
    expect(res.status).toBe(403)
  })
})

describe('the shared token at POST /login (#3371)', () => {
  it('answers 401 and sets no cookie for a form with only a token field', async () => {
    const base = await start()
    const res = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ token: TOKEN }) })
    expect(res.status).toBe(401)
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  it('is not accepted in the password field', async () => {
    const base = await start()
    expect((await passwordLogin(base, TOKEN)).status).toBe(401)
  })

  it('still reaches the API as a bearer', async () => {
    const base = await start()
    expect((await fetch(`${base}/api/rows`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(200)
  })
})

describe('the login page (#3299)', () => {
  /** GET / with a chosen Host header; `fetch` cannot set Host, so this goes through node:http. */
  const getLogin = (base: string, host: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const url = new URL(base)
      const req = request({ host: url.hostname, port: url.port, path: '/', headers: { host } }, (res) => {
        let body = ''
        res.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
        res.on('end', () => resolve(body))
      })
      req.on('error', reject)
      req.end()
    })

  it('offers the passkey button only on the host of hub.origin, and always the password field', async () => {
    const base = await start()
    const onOrigin = await getLogin(base, 'hub-mac.tailnet-example.ts.net:8977')
    expect(onOrigin).toContain('name="password"')
    expect(onOrigin).toContain('id="passkey"')
    const onLoopback = await getLogin(base, `127.0.0.1:${new URL(base).port}`)
    expect(onLoopback).toContain('name="password"')
    expect(onLoopback).not.toContain('id="passkey"')
  })

  it('renders no token form', async () => {
    const base = await start()
    const html = await getLogin(base, `127.0.0.1:${new URL(base).port}`)
    expect(html).not.toContain('name="token"')
    expect(html).not.toMatch(/hub token/i)
    expect(html).not.toContain('<details')
  })

  it('shows the same page, with no token form, after a failed password', async () => {
    const base = await start()
    const res = await passwordLogin(base, 'wrong password here')
    expect(res.status).toBe(401)
    const html = await res.text()
    expect(html).toContain('That password is not valid.')
    expect(html).not.toContain('name="token"')
  })

  it('offers no passkey button when hub.origin is unset', async () => {
    const base = await start({ origin: undefined })
    expect(await getLogin(base, 'hub-mac.tailnet-example.ts.net:8977')).not.toContain('id="passkey"')
  })
})

describe('the passkey count the Settings card reads (#3370)', () => {
  it('answers GET /account/passkey with the registered count and whether hub.origin is set, to the bearer token', async () => {
    const base = await start()
    const read = () => fetch(`${base}/account/passkey`, { headers: { authorization: bearer.authorization } })
    expect(await (await read()).json()).toEqual({ count: 0, configured: true })
    await registerPasskey(base, createSoftwareAuthenticator(RP_ID))
    await registerPasskey(base, createSoftwareAuthenticator(RP_ID))
    expect(await (await read()).json()).toEqual({ count: 2, configured: true })
  })

  it('answers configured: false when hub.origin is unset, so the card can say why Register cannot work', async () => {
    const base = await start({ origin: undefined })
    const res = await fetch(`${base}/account/passkey`, { headers: { authorization: bearer.authorization } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ count: 0, configured: false })
  })

  it('answers 401 to a request with no token and no session', async () => {
    const base = await start()
    expect((await fetch(`${base}/account/passkey`)).status).toBe(401)
  })
})
