// #2358: the hub serves the picker page and its assets same-origin with /api. A browser logs in once with the hub token and holds a session cookie;
// the page carries no token. Bearer auth keeps working for CLIs and agents. See reqts/hub-page.md.
import { request, type Server } from 'node:http'
import { connect as tcpConnect } from 'node:net'
import { io } from 'socket.io-client'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/index.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { hubLogin, setHubPassword, TEST_PASSWORD } from '../../helpers/hub-login.ts'

const TOKEN = 'hub-secret-token-for-tests'
const BUILD = 'build-abc123'

const servers: Server[] = []
afterAll(() => Promise.all(servers.map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections() }))))

const start = async (token = TOKEN, extra: { stateStore?: ReturnType<typeof createMemoryStateStore>; now?: () => number; bodyTimeoutMs?: number } = {}) => {
  const { stateStore, ...pageExtra } = extra
  const app = createHubApp({ token, version: '1', ...(stateStore === undefined ? {} : { stateStore }), page: { script: async () => 'window.__page = 1', style: async () => 'body{}', buildId: BUILD, ...pageExtra } })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return base
}

/** Logs in the way the login form does and returns the `Cookie` header value a browser would send back. */
const login = async (base: string, token = TOKEN): Promise<{ status: number; cookie: string | null; setCookie: string | null }> => {
  const res = await hubLogin(base, token)
  const setCookie = res.headers.get('set-cookie')
  return { status: res.status, setCookie, cookie: setCookie === null ? null : (setCookie.split(';')[0] ?? null) }
}

describe('the page the hub serves (#2358)', () => {
  it('serves the shell at / for a logged-in browser, with a build-versioned script and no token in it', async () => {
    const base = await start()
    const { cookie } = await login(base)
    const res = await fetch(`${base}/`, { headers: { cookie: cookie ?? '' } })
    const html = await res.text()
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(html).toContain(`/page.js?v=${BUILD}`)
    expect(html).toContain('"sameOrigin":true')
    expect(html).not.toContain(TOKEN)
  })

  it('serves /rows, /settings, /setup, /stats, /lessons, /scorecard and /merge-lane as the same shell', async () => {
    const base = await start()
    const { cookie } = await login(base)
    for (const path of ['/rows', '/settings', '/setup', '/stats', '/lessons', '/scorecard', '/merge-lane', '/nightly']) {
      const res = await fetch(`${base}${path}`, { headers: { cookie: cookie ?? '' } })
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('id="app"')
    }
  })

  it('serves /v2 (the redesigned home) as the same shell, and / serves it too (docketship#5078)', async () => {
    const base = await start()
    const { cookie } = await login(base)
    for (const path of ['/v2', '/']) {
      const res = await fetch(`${base}${path}`, { headers: { cookie: cookie ?? '' } })
      expect(res.status, path).toBe(200)
      const html = await res.text()
      expect(html, path).toContain('id="app"')
      expect(html, path).toContain(`/page.js?v=${BUILD}`)
    }
    const anon = await fetch(`${base}/v2`)
    expect(anon.status).toBe(401)
  })

  it('serves /v2/rows as the same shell, and /rows serves the same shell (docketship#5082)', async () => {
    const base = await start()
    const { cookie } = await login(base)
    for (const path of ['/v2/rows', '/rows']) {
      const res = await fetch(`${base}${path}`, { headers: { cookie: cookie ?? '' } })
      expect(res.status, path).toBe(200)
      const html = await res.text()
      expect(html, path).toContain('id="app"')
      expect(html, path).toContain(`/page.js?v=${BUILD}`)
    }
    expect((await fetch(`${base}/v2/rows`)).status).toBe(401)
  })

  it('serves /v2/priority as the same shell, and /priority serves the same shell (docketship#5082)', async () => {
    const base = await start()
    const { cookie } = await login(base)
    for (const path of ['/v2/priority', '/priority']) {
      const res = await fetch(`${base}${path}`, { headers: { cookie: cookie ?? '' } })
      expect(res.status, path).toBe(200)
      const html = await res.text()
      expect(html, path).toContain('id="app"')
      expect(html, path).toContain(`/page.js?v=${BUILD}`)
    }
    expect((await fetch(`${base}/v2/priority`)).status).toBe(401)
  })

  it('serves /v2/stats and /v2/lessons as the same shell, and /stats serves the same shell (docketship#5082)', async () => {
    const base = await start()
    const { cookie } = await login(base)
    for (const path of ['/v2/stats', '/v2/lessons', '/v2/merge-lane', '/v2/needs', '/needs', '/stats']) {
      const res = await fetch(`${base}${path}`, { headers: { cookie: cookie ?? '' } })
      expect(res.status, path).toBe(200)
      const html = await res.text()
      expect(html, path).toContain('id="app"')
      expect(html, path).toContain(`/page.js?v=${BUILD}`)
    }
    expect((await fetch(`${base}/v2/stats`)).status).toBe(401)
  })

  it('serves /v2/setup as the same shell, and /setup serves the same shell (reqts/v2-setup.md)', async () => {
    const base = await start()
    const { cookie } = await login(base)
    for (const path of ['/v2/setup', '/setup']) {
      const res = await fetch(`${base}${path}`, { headers: { cookie: cookie ?? '' } })
      expect(res.status, path).toBe(200)
      const html = await res.text()
      expect(html, path).toContain('id="app"')
      expect(html, path).toContain(`/page.js?v=${BUILD}`)
    }
    expect((await fetch(`${base}/v2/setup`)).status).toBe(401)
  })

  it('serves /v2/lessons as the same shell, and /lessons is still the shell for the current Lessons page (docketship#5082)', async () => {
    const base = await start()
    const { cookie } = await login(base)
    for (const path of ['/v2/lessons', '/lessons']) {
      const res = await fetch(`${base}${path}`, { headers: { cookie: cookie ?? '' } })
      expect(res.status, path).toBe(200)
      const html = await res.text()
      expect(html, path).toContain('id="app"')
      expect(html, path).toContain(`/page.js?v=${BUILD}`)
    }
    expect((await fetch(`${base}/v2/lessons`)).status).toBe(401)
  })

  it('serves the page script and styles, which hold no secret, without a login', async () => {
    const base = await start()
    const js = await fetch(`${base}/page.js?v=${BUILD}`)
    expect(js.status).toBe(200)
    expect(js.headers.get('content-type')).toContain('text/javascript')
    expect(await js.text()).toBe('window.__page = 1')
    const css = await fetch(`${base}/page.css`)
    expect(css.headers.get('content-type')).toContain('text/css')
    expect(await css.text()).toBe('body{}')
    for (const path of ['/layout.css', '/theme.css']) expect((await fetch(`${base}${path}`)).status).toBe(200)
  })

  it('answers the build id at /api/build without a login', async () => {
    const res = await fetch(`${await start()}/api/build`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ build: BUILD })
  })

  it('shows the login form, not the shell, at / to a browser with no session', async () => {
    const res = await fetch(`${await start()}/`)
    const html = await res.text()
    expect(res.status).toBe(401)
    expect(html).toContain('<form')
    expect(html).toContain('action="/login"')
    expect(html).not.toContain('/page.js')
  })
})

describe('browser auth (#2358)', () => {
  it('sets an HttpOnly SameSite=Lax session cookie that is not the token, after a login with the password, so a page opened from a link or another app is signed in', async () => {
    const { status, cookie, setCookie } = await login(await start())
    expect(status).toBe(303)
    expect(cookie).not.toBeNull()
    expect(setCookie).toMatch(/HttpOnly/i)
    expect(setCookie).toMatch(/SameSite=Lax/i)
    expect(setCookie).not.toContain(TOKEN)
  })

  it('refuses a login with a wrong credential and sets no cookie', async () => {
    const { status, cookie } = await login(await start(), 'wrong')
    expect(status).toBe(401)
    expect(cookie).toBeNull()
  })

  it('refuses an unauthenticated browser request to /api', async () => {
    const res = await fetch(`${await start()}/api/system`)
    expect(res.status).toBe(401)
  })

  it('accepts the session cookie on /api', async () => {
    const base = await start()
    const { cookie } = await login(base)
    const res = await fetch(`${base}/api/system`, { headers: { cookie: cookie ?? '' } })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true })
  })

  it('still accepts the bearer token for CLIs and agents', async () => {
    const base = await start()
    expect((await fetch(`${base}/api/system`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(200)
  })

  it('refuses a cookie minted by a hub with another token', async () => {
    const { cookie } = await login(await start('another-token'), 'another-token')
    const base = await start()
    expect((await fetch(`${base}/api/system`, { headers: { cookie: cookie ?? '' } })).status).toBe(401)
  })

  it('refuses a cookie-authenticated write from another origin', async () => {
    const base = await start()
    const { cookie } = await login(base)
    const headers = { cookie: cookie ?? '', origin: 'https://evil.example.com', 'content-type': 'application/json' }
    const res = await fetch(`${base}/api/system:refresh`, { method: 'POST', headers, body: '{}' })
    expect(res.status).toBe(403)
  })

  it('accepts a cookie-authenticated write from the hub\'s own origin', async () => {
    const base = await start()
    const { cookie } = await login(base)
    const res = await fetch(`${base}/api/system:refresh`, { method: 'POST', headers: { cookie: cookie ?? '', origin: base, 'content-type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(200)
  })

  it('opens the live-events socket for a same-origin page holding the cookie, and refuses one with neither cookie nor token', async () => {
    const base = await start()
    const { cookie } = await login(base)
    const connect = (extraHeaders: Record<string, string>) =>
      new Promise<'connected' | 'refused'>((resolve) => {
        const socket = io(base, { reconnection: false, timeout: 1500, transports: ['websocket'], extraHeaders })
        socket.once('connect', () => { socket.disconnect(); resolve('connected') })
        socket.once('connect_error', () => { socket.disconnect(); resolve('refused') })
      })
    expect(await connect({ cookie: cookie ?? '', origin: base })).toBe('connected')
    expect(await connect({ origin: base })).toBe('refused')
  })
})

describe('a hub with no page configured (#2358)', () => {
  it('answers / with 404', async () => {
    const app = createHubApp({ token: TOKEN, version: '1' })
    const { server, base } = await listenHub(app)
    servers.push(server)
    expect((await fetch(`${base}/`)).status).toBe(404)
    expect((await fetch(`${base}/page.js`)).status).toBe(404)
  })
})

const jsonPost = (base: string, path: string, headers: Record<string, string>) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' })
const systemGet = async (base: string, cookie: string): Promise<number> => (await fetch(`${base}/api/system`, { headers: { cookie } })).status

describe('origin rules (#2358 review)', () => {
  it('refuses a cookie-authenticated write that carries no Origin', async () => {
    const base = await start()
    const { cookie } = await login(base)
    expect((await jsonPost(base, '/api/system:refresh', { cookie: cookie ?? '' })).status).toBe(403)
  })

  it('refuses a login from a foreign Origin, and accepts one with no Origin (a non-browser)', async () => {
    const base = await start()
    await setHubPassword(base, TOKEN)
    const post = (headers: Record<string, string>) => fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams({ password: TEST_PASSWORD }) })
    expect((await post({ origin: 'https://evil.example.com' })).status).toBe(403)
    expect((await post({})).status).toBe(303)
  })

  it('refuses a socket that holds a valid cookie but comes from a foreign Origin', async () => {
    const base = await start()
    const { cookie } = await login(base)
    const result = await new Promise<'connected' | 'refused'>((resolve) => {
      const socket = io(base, { reconnection: false, timeout: 1500, transports: ['websocket'], extraHeaders: { cookie: cookie ?? '', origin: 'https://evil.example.com' } })
      socket.once('connect', () => { socket.disconnect(); resolve('connected') })
      socket.once('connect_error', () => { socket.disconnect(); resolve('refused') })
    })
    expect(result).toBe('refused')
  })
})

describe('session secret and revocation (#2358 review)', () => {
  it('keeps a session across a hub restart that shares the store, and drops it on a store with another secret', async () => {
    const store = createMemoryStateStore()
    const { cookie } = await login(await start(TOKEN, { stateStore: store }))
    expect(await systemGet(await start(TOKEN, { stateStore: store }), cookie ?? '')).toBe(200)
    expect(await systemGet(await start(TOKEN, { stateStore: createMemoryStateStore() }), cookie ?? '')).toBe(401)
  })

  it('stores one session record per login (#3298) and does not derive the cookie from the token', async () => {
    const store = createMemoryStateStore()
    const base = await start(TOKEN, { stateStore: store })
    const first = await login(base)
    expect(Object.keys(await store.getAllRecords('page-sessions'))).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)])
    const other = await login(await start(TOKEN, { stateStore: createMemoryStateStore() }))
    expect(first.cookie).not.toBe(other.cookie)
  })

  it('revokes every browser session with system:revoke, which needs the bearer token, and a new login works after', async () => {
    const base = await start()
    const { cookie } = await login(base)
    expect(await systemGet(base, cookie ?? '')).toBe(200)
    expect((await jsonPost(base, '/api/system:revoke', { cookie: cookie ?? '', origin: base })).status).toBe(401)
    expect((await jsonPost(base, '/api/system:revoke', { authorization: `Bearer ${TOKEN}` })).status).toBe(200)
    expect(await systemGet(base, cookie ?? '')).toBe(401)
    expect(await systemGet(base, (await login(base)).cookie ?? '')).toBe(200)
  })

  it('keeps the session cookie for 90 days', async () => {
    expect((await login(await start())).setCookie).toMatch(/Max-Age=7776000(;|,|$)/)
  })

  it('refuses a cookie past its 90 days', async () => {
    let now = 1_800_000_000_000
    const base = await start(TOKEN, { now: () => now })
    const { cookie } = await login(base)
    now += 89 * 86_400_000
    expect(await systemGet(base, cookie ?? '')).toBe(200)
    now += 2 * 86_400_000
    expect(await systemGet(base, cookie ?? '')).toBe(401)
  })

  it('accepts a duplicated cookie name when one value verifies, in either order', async () => {
    const base = await start()
    const { cookie } = await login(base)
    const name = (cookie ?? '').split('=')[0]
    expect(await systemGet(base, `${name}=planted; ${cookie}`)).toBe(200)
    expect(await systemGet(base, `${cookie}; ${name}=planted`)).toBe(200)
    expect(await systemGet(base, `${name}=planted; ${name}=also-planted`)).toBe(401)
  })
})

describe('login abuse limits (#2358 review)', () => {
  const wrong = (base: string) => fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ password: 'wrong' }) })

  it('answers 429 after 10 failed attempts from one address in a minute, even for the right password, and recovers after the minute', async () => {
    let now = 1_800_000_000_000
    const base = await start(TOKEN, { now: () => now })
    for (let i = 0; i < 10; i++) expect((await wrong(base)).status).toBe(401)
    expect((await wrong(base)).status).toBe(429)
    expect((await login(base)).status).toBe(429)
    now += 61_000
    expect((await login(base)).status).toBe(303)
  })

  it('answers 408 to a login whose body never finishes', async () => {
    const base = await start(TOKEN, { bodyTimeoutMs: 150 })
    const { port } = new URL(base)
    const status = await new Promise<string>((resolve, reject) => {
      const socket = tcpConnect(Number(port), '127.0.0.1', () => socket.write(`POST /login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 100\r\n\r\npassword=`))
      let data = ''
      socket.on('data', (chunk) => { data += chunk.toString(); socket.destroy(); resolve(data.split('\r\n')[0] ?? '') })
      socket.on('error', reject)
      setTimeout(() => { socket.destroy(); resolve('no answer') }, 3000)
    })
    expect(status).toContain('408')
  })
})

describe('the Secure flag (#2358 review)', () => {
  const loginWith = async (base: string, headers: Record<string, string>): Promise<string | null> => {
    await setHubPassword(base, TOKEN)
    return new Promise((resolve, reject) => {
      const body = new URLSearchParams({ password: TEST_PASSWORD }).toString()
      const { port } = new URL(base)
      const req = request({ host: '127.0.0.1', port: Number(port), path: '/login', method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(body.length), ...headers } }, (res) => { res.resume(); resolve(String(res.headers['set-cookie']?.[0] ?? '')) })
      req.on('error', reject)
      req.end(body)
    })
  }

  it('sets Secure behind tailscale serve (X-Forwarded-Proto https) and for a .ts.net Host', async () => {
    const base = await start()
    expect(await loginWith(base, { 'x-forwarded-proto': 'https' })).toMatch(/; Secure/)
    expect(await loginWith(base, { host: 'alpha.tailnet-example.ts.net:8977' })).toMatch(/; Secure/)
  })

  it('leaves Secure off for plain http on loopback', async () => {
    expect(await loginWith(await start(), {})).not.toMatch(/Secure/)
  })
})
