// #3300: each credential reaches only the routes its kind needs. A machine token opens the agent's routes (and the GitHub installation token),
// a session cookie and a `read` API token never reach `:token`, and a `read` API token cannot press a verb. docketship#21: a `write` API token, the
// credential `join` writes since docketship#3, reaches `:token` too.
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMachineTokens, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { hubLogin } from '../../helpers/hub-login.ts'

const SHARED = 'shared-hub-token'
const INSTALLATION_TOKEN = 'ghs_installation_token'
const json = { 'Content-Type': 'application/json' }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const broker: TokenBroker = {
  kind: 'app',
  tokenFor: async () => INSTALLATION_TOKEN,
  cachedTokenFor: () => null,
  scopedTokenFor: async () => ({ token: INSTALLATION_TOKEN, expiresAt: 1_000_000 + 3_600_000, cached: false }),
}

interface Rig {
  base: string
  /** A browser sign-in: the cookie a `/login` with the owner's password answers (the bearer token sets the password first). */
  session(): Promise<string>
  /** A token a pairing code redeems to. */
  machine(): Promise<string>
  /** The named `write` token a pairing code redeems to when `join` sends the machine's name (docketship#3). */
  joined(machineName: string): Promise<string>
  /** A named API token, created the way Settings creates it: a write on a session. */
  apiToken(scope: 'read' | 'write', cookie: string): Promise<string>
}

async function rig(stateStore = createMemoryStateStore()): Promise<Rig> {
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req', machineTokens: createMachineTokens(createMemoryStateStore()) })
  const app = createHubApp({
    token: SHARED,
    version: '1',
    stateStore,
    github: createHubGithub({ store: createMemoryStateStore(), broker, repos: ['acme/app'], now: () => 1_000_000 }),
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
    async joined(machineName) {
      const paired = await fetch(`${base}/api/setup-page:pair`, { method: 'POST', headers: { ...json, Authorization: `Bearer ${SHARED}` }, body: JSON.stringify({ hubUrl: 'https://hub.example.com' }) })
      const { code } = (await paired.json()) as { code: string }
      const res = await fetch(`${base}/pair/redeem`, { method: 'POST', headers: json, body: JSON.stringify({ code, machineName }) })
      return ((await res.json()) as { apiToken: string }).apiToken
    },
    async apiToken(scope, cookie) {
      const res = await fetch(`${base}/api/api-tokens`, { method: 'POST', headers: { ...json, cookie, origin: base }, body: JSON.stringify({ name: `script-${scope}`, scope }) })
      expect(res.status).toBe(201)
      return ((await res.json()) as { token: string }).token
    },
  }
}

const bearer = (token: string): Record<string, string> => ({ ...json, Authorization: `Bearer ${token}` })
const status = async (r: Rig, method: string, path: string, headers: Record<string, string>): Promise<number> =>
  (await fetch(`${r.base}${path}`, { method, headers: { ...headers, ...(headers.cookie === undefined ? {} : { origin: r.base }) }, ...(method === 'GET' ? {} : { body: '{}' }) })).status

describe('a machine token reaches the agent routes and the installation token (#3300)', () => {
  it('gets 403 on POST /api/rows/{id}:merge and 200 on the repo token route', async () => {
    const r = await rig()
    const machine = await r.machine()
    expect(await status(r, 'POST', '/api/rows/story%3Aacme%2Fapp%237:merge', bearer(machine))).toBe(403)
    expect(await status(r, 'POST', '/api/repos/acme/app:token', bearer(machine))).toBe(200)
  })

  it('still reads the rows and posts a budget turn, the routes the joined machine\'s CLIs call', async () => {
    const r = await rig()
    const machine = await r.machine()
    expect(await status(r, 'GET', '/api/rows', bearer(machine))).toBe(200)
    expect(await status(r, 'POST', '/api/limits/budget:turn', bearer(machine))).not.toBe(403)
  })

  it('gets 403 where it never had business: minting an API token, the Settings writes and revoking a machine', async () => {
    const r = await rig()
    const machine = await r.machine()
    expect(await status(r, 'POST', '/api/api-tokens', bearer(machine))).toBe(403)
    expect(await status(r, 'POST', '/api/limits:save', bearer(machine))).toBe(403)
    expect(await status(r, 'POST', '/api/machines/laptop:revoke', bearer(machine))).toBe(403)
  })
})

describe('a session cookie and a read API token never reach the repo token route (#3300)', () => {
  it('answers a session cookie 403 on POST /api/repos/{owner}/{name}:token', async () => {
    const r = await rig()
    const cookie = await r.session()
    expect(await status(r, 'POST', '/api/repos/acme/app:token', { ...json, cookie })).toBe(403)
  })

  it('answers a read token 403 on the same route', async () => {
    const r = await rig()
    const cookie = await r.session()
    expect(await status(r, 'POST', '/api/repos/acme/app:token', bearer(await r.apiToken('read', cookie)))).toBe(403)
  })

  it('keeps the shared bearer on the route, since a hand-joined machine sends it there until the shared token ends', async () => {
    const r = await rig()
    expect(await status(r, 'POST', '/api/repos/acme/app:token', bearer(SHARED))).toBe(200)
  })
})

// docketship#21: since docketship#3, `join` redeems a pairing code for a named `write` token and writes it to DOCKETSHIP_API_TOKEN, which every
// docketship CLI sends first. That token opens /agent-link, so it is the machine's credential; a story thread's App token lookup needs it on `:token`.
describe('the named write token a joined machine holds reaches the repo token route (docketship#21)', () => {
  it('answers 200 on POST /api/repos/{owner}/{name}:token for the token /pair/redeem hands a named machine', async () => {
    const r = await rig()
    const joined = await r.joined('laptop')
    const res = await fetch(`${r.base}/api/repos/acme/app:token`, { method: 'POST', headers: bearer(joined), body: '{}' })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { token: string }).token).toBe(INSTALLATION_TOKEN)
  })

  it('answers 200 for a write token minted in Settings, which opens /agent-link the same way', async () => {
    const r = await rig()
    expect(await status(r, 'POST', '/api/repos/acme/app:token', bearer(await r.apiToken('write', await r.session())))).toBe(200)
  })
})

describe('a named API token (#3300)', () => {
  it('lets a read token GET /api/rows and answers it 403 on POST /api/rows/{id}:start', async () => {
    const r = await rig()
    const read = await r.apiToken('read', await r.session())
    expect(await status(r, 'GET', '/api/rows', bearer(read))).toBe(200)
    expect(await status(r, 'POST', '/api/rows/story%3Aacme%2Fapp%237:start', bearer(read))).toBe(403)
  })

  it('lets a write token reach the verb: a 404 for the unknown row, not a 403', async () => {
    const r = await rig()
    const write = await r.apiToken('write', await r.session())
    expect(await status(r, 'POST', '/api/rows/story%3Aacme%2Fapp%237:start', bearer(write))).not.toBe(403)
  })

  it('never lets an API token mint or revoke API tokens', async () => {
    const r = await rig()
    const write = await r.apiToken('write', await r.session())
    expect(await status(r, 'POST', '/api/api-tokens', bearer(write))).toBe(403)
    expect(await status(r, 'GET', '/api/api-tokens', bearer(write))).toBe(403)
  })

  it('shows the token once and lists it by name, scope and digest only', async () => {
    const r = await rig()
    const cookie = await r.session()
    const token = await r.apiToken('read', cookie)
    const listed = await fetch(`${r.base}/api/api-tokens`, { headers: { cookie } })
    const body = JSON.stringify(await listed.json())
    expect(body).toContain('script-read')
    expect(body).not.toContain(token)
  })

  it('answers 401 for a revoked token from the next request on', async () => {
    const r = await rig()
    const cookie = await r.session()
    const token = await r.apiToken('read', cookie)
    const listed = (await (await fetch(`${r.base}/api/api-tokens`, { headers: { cookie } })).json()) as { tokens: Array<{ id: string }> }
    const id = listed.tokens[0]?.id ?? ''
    const revoked = await fetch(`${r.base}/api/api-tokens/${id}:revoke`, { method: 'POST', headers: { ...json, cookie, origin: r.base }, body: '{}' })
    expect(revoked.status).toBe(200)
    expect(await status(r, 'GET', '/api/rows', bearer(token))).toBe(401)
  })

  it('keeps tokens across a hub restart over the same store', async () => {
    const store = createMemoryStateStore()
    const first = await rig(store)
    const token = await first.apiToken('read', await first.session())
    const second = await rig(store)
    expect(await status(second, 'GET', '/api/rows', bearer(token))).toBe(200)
  })
})
