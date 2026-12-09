// #2361: the hub serves the setup, theme, host appearance and tailnet access data the bridge's routes read from the local machine. Machine-local facts reach the hub through the agent's
// `machine` command over the real agent link; the agent runs the bridge's own readers and setup service. Each case mirrors a bridge test (tests/integration/onboard-setup.test.ts,
// theme-setup.test.ts, tailnet-access-route.test.ts, page-routes.test.ts) so the old behaviour is checked against the new path. No test spawns `gh` or `tailscale`, or reaches T3.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { request as httpRequest, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgent, createT3Commands, createT3ThreadReader, createWsSocketFactory, type Agent } from '../../../packages/agent/src/index.js'
import { createMachineOps } from '../../../packages/agent/src/machine-ops.js'
import { createAgentLink, createHubApp, createMemoryThreadStore, type AgentLink } from '../../../packages/hub/src/index.ts'
import { createSetupService } from '../../../src/onboard/service.js'
import { PrefsStore } from '../../../src/state/prefs-store.js'
import type { TailnetAccess } from '../../../src/host/tailnet-access.js'
import { createThemeSetup } from '../../../src/host/theme-setup.js'
import { createFixture, fakeClient } from '../agent/agent-fixture.js'
import { onboardFixture, writeRegistry, type OnboardFixture } from '../../helpers/onboard-fixture.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { tmpDir } from '../../helpers/tmp.js'
import { hubLogin } from '../../helpers/hub-login.ts'

const TOKEN = 'test-token'
const NOW = new Date('2026-11-07T12:00:00.000Z')
const VARS = { '--background': 'oklch(0.145 0 0)', '--foreground': 'oklch(0.985 0 0)', '--card': 'oklch(0.2 0 0)', '--accent': 'oklch(0.62 0.19 259)', '--accent-foreground': 'oklch(1 0 0)' }
const NO_PROJECT = { id: 'no-project-id', title: 'No project', workspaceRoot: '/Users/owner/.t3/scratch' }
const READY: TailnetAccess = { state: 'ready', bridgePort: 8974, addresses: [{ kind: 'ip', origin: 'http://100.122.199.85:8975' }], missingAllowedHosts: [] }

const servers: Server[] = []
const stops: Array<() => void> = []
const links: AgentLink[] = []
afterEach(async () => {
  for (const stop of stops.splice(0)) stop()
  for (const link of links.splice(0)) link.close()
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

interface RigOptions {
  fx?: OnboardFixture
  allowCommands?: boolean
  /** `none`: no agent connects. `plain`: an agent with no `machine` support. */
  agent?: 'machine' | 'none' | 'plain'
  readT3Theme?: () => Promise<string | null>
  hostAppearance?: () => Promise<'light' | 'dark' | null>
  tailnetAccess?: () => Promise<TailnetAccess>
  relayLogin?: Parameters<typeof createSetupService>[0]['relayLogin']
  page?: boolean
}

/** A hub with `agent` connected over a real WebSocket link, the agent's machine ops built from the bridge's own setup service and theme setup over fakes. */
async function rig(options: RigOptions = {}) {
  const fx = options.fx ?? onboardFixture({ withConfig: true })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 5000, log: () => {}, newId: (() => { let n = 0; return () => `req-${++n}` })() })
  links.push(link)
  const app = createHubApp({
    token: TOKEN, version: '1', link, allowCommands: options.allowCommands ?? true,
    ...(options.page === true ? { page: { script: async () => '', style: async () => '', buildId: 'b1' } } : {}),
  })
  const { server, port, base } = await listenHub(app)
  servers.push(server)
  const dir = tmpDir('machine-facts-')
  const configPath = join(dir, 't3-theme.json')
  const launched: Array<{ threadId: string; text: string }> = []
  let ids = 0
  const themeSetup = createThemeSetup({
    t3: {
      assertProtocol: async () => {},
      shell: async () => ({ projects: [NO_PROJECT], threads: [] }),
      launchThread: async (input) => { launched.push({ threadId: input.threadId, text: input.text }); return { threadId: input.threadId } },
      settleThread: async () => ({ sequence: 1 }),
    },
    settings: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
    newId: () => `id-${++ids}`,
    now: () => NOW.toISOString(),
    configPath,
    reportUrl: `${base}/api/t3-theme-report`,
    log: () => {},
    settleRetry: { attempts: 1, delayMs: 1, sleep: async () => {} },
  })
  const prefs = new PrefsStore(join(fx.dir, 'prefs.json'))
  const setup = createSetupService({ ctx: fx.ctx, prefs, ...(options.relayLogin === undefined ? {} : { relayLogin: options.relayLogin }) })
  const machine = createMachineOps({
    readT3Theme: options.readT3Theme ?? (async () => 'dracula'),
    hostAppearance: options.hostAppearance ?? (async () => 'dark'),
    tailnetAccess: options.tailnetAccess ?? (async () => READY),
    themeSetup,
    setup,
    probe: async () => ({ t3: 'ok', load: 0, freeMemMb: 0 }),
  })
  let agent: Agent | undefined
  if (options.agent !== 'none') {
    const { client } = fakeClient()
    const fx2 = createFixture()
    agent = createAgent({
      hubUrl: `ws://127.0.0.1:${port}/agent-link`, machineId: 'beta', agentVersion: '0', t3EnvironmentId: null, bootId: 'boot-1',
      reader: createT3ThreadReader({ dbPath: fx2.dbPath, now: () => NOW, warn: () => {} }),
      commands: createT3Commands({ client, newId: () => 'id', openThread: async () => {}, environmentId: () => null, ...(options.agent === 'plain' ? {} : { machine }) }),
      createSocket: createWsSocketFactory(TOKEN), timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle) }, log: () => {}, pollIntervalMs: 0, reconnect: { baseMs: 20, maxMs: 50 },
    })
    stops.push(() => agent?.stop())
    agent.start()
    await waitFor(() => link.connected().includes('beta') && (options.agent === 'plain' || link.serves('beta', 'machine')))
  }
  const call = (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    fetch(`${base}${path}`, { method: init.method ?? 'GET', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...init.headers }, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) })
  return { base, call, fx, prefs, launched, configPath, link }
}

async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
  if (!done()) throw new Error('timed out waiting for the agent to connect')
}

const post = (r: Awaited<ReturnType<typeof rig>>, path: string, body: unknown = {}) => r.call(path, { method: 'POST', body })

interface SetupBody { steps: Array<{ id: string; detection: { status: string; gap?: unknown; reason?: string } }>; resumeAt: string | null; tiers: Record<string, number>; signIn: { pending: boolean; error: string | null } }
const status = (body: SetupBody, id: string): string | undefined => body.steps.find((s) => s.id === id)?.detection.status

describe('GET /api/setup', () => {
  it('reports every step done when each piece is already in place, with the bridge body shape', async () => {
    const fx = onboardFixture({ withConfig: true, repos: { 'octo/alpha': { label: true, epics: 1 }, 'octo/beta': { label: true, epics: 2 } } })
    writeRegistry(fx, ['octo/alpha', 'octo/beta'])
    const r = await rig({ fx })
    await r.prefs.set('picker.view', 'needs-me')
    const res = await r.call('/api/setup')
    expect(res.status).toBe(200)
    const body = (await res.json()) as SetupBody
    expect(body.steps.map((s) => s.id)).toEqual(['who', 'machine', 'repos', 'repo-setup', 'events', 'first-view'])
    expect(body.steps.filter((s) => s.detection.status === 'gap')).toEqual([])
    expect(body.resumeAt).toBeNull()
    expect(body.signIn).toEqual({ pending: false, error: null })
  })

  it('resumes at step 3 when the registry is empty, and offers each owned repo with a local checkout', async () => {
    const fx = onboardFixture({ withConfig: true })
    const r = await rig({ fx })
    const body = (await (await r.call('/api/setup')).json()) as SetupBody
    expect(body.resumeAt).toBe('repos')
    const gap = body.steps.find((s) => s.id === 'repos')?.detection.gap as { candidates: Array<{ repo: string; dir: string }> }
    expect(gap.candidates).toEqual([{ repo: 'octo/alpha', dir: fx.checkoutOf('octo/alpha') }, { repo: 'octo/beta', dir: fx.checkoutOf('octo/beta') }])
  })

  it('stops step 1 with the scope to refresh when the token lacks repo scope', async () => {
    const fx = onboardFixture({ withConfig: true })
    fx.scopes.value = 'gist'
    const r = await rig({ fx })
    const body = (await (await r.call('/api/setup')).json()) as SetupBody
    expect(body.steps[0]?.detection).toEqual({ status: 'gap', gap: { kind: 'missing-scope', scope: 'repo' } })
  })

  it('answers 503 while no agent is connected, and 503 for an agent that does not serve machine commands', async () => {
    expect((await (await rig({ agent: 'none' })).call('/api/setup')).status).toBe(503)
    expect((await (await rig({ agent: 'plain' })).call('/api/setup')).status).toBe(503)
  })

  it('needs the bearer token', async () => {
    const r = await rig()
    expect((await fetch(`${r.base}/api/setup`)).status).toBe(401)
  })
})

describe('POST /api/setup:apply-repos', () => {
  it('adds one registry entry per chosen repo, as the bridge route does', async () => {
    const fx = onboardFixture({ withConfig: true })
    const r = await rig({ fx })
    const res = await post(r, '/api/setup:apply-repos', { repos: ['octo/alpha', 'octo/beta'] })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ added: ['octo/alpha', 'octo/beta'] })
    const registry = JSON.parse(readFileSync(fx.ctx.registryPath, 'utf8')) as Array<Record<string, unknown>>
    expect(registry.map((entry) => entry.tracker)).toEqual(['github octo/alpha', 'github octo/beta'])
    expect(status((await (await r.call('/api/setup')).json()) as SetupBody, 'repos')).toBe('done')
  })

  it('answers 400 with the reason for a repo that is not an owned repo with a local checkout, and for a body with no repos', async () => {
    const r = await rig({ fx: onboardFixture({ withConfig: true }) })
    const stranger = await post(r, '/api/setup:apply-repos', { repos: ['stranger/gamma'] })
    expect(stranger.status).toBe(400)
    expect(((await stranger.json()) as { message: string }).message).toContain('stranger/gamma')
    const empty = await post(r, '/api/setup:apply-repos', {})
    expect(empty.status).toBe(400)
    expect(((await empty.json()) as { message: string }).message).toBe('body needs a non-empty repos array')
  })

  it('is refused with 403 on a read-only hub, and the registry stays unwritten', async () => {
    const fx = onboardFixture({ withConfig: true })
    const r = await rig({ fx, allowCommands: false })
    expect((await post(r, '/api/setup:apply-repos', { repos: ['octo/alpha'] })).status).toBe(403)
    expect(existsSync(fx.ctx.registryPath)).toBe(false)
  })
})

describe('POST /api/setup:apply-repo-setup', () => {
  const rowsFor = (...repos: string[]) => repos.map((repo) => ({ repo, label: true, epic: { doneWhen: 'a first story ships' } }))

  it('creates the label and a starter epic for each row and answers one result per repo', async () => {
    const fx = onboardFixture({ withConfig: true })
    writeRegistry(fx, ['octo/alpha', 'octo/beta'])
    const r = await rig({ fx })
    const res = await post(r, '/api/setup:apply-repo-setup', { rows: rowsFor('octo/alpha', 'octo/beta') })
    const body = (await res.json()) as { results: Array<{ repo: string; ok: boolean }> }
    expect(body.results.map((x) => [x.repo, x.ok])).toEqual([['octo/alpha', true], ['octo/beta', true]])
    expect(fx.repos['octo/alpha']).toMatchObject({ label: true, epics: 1 })
  })

  it('leaves the other repos applied when one repo fails, and names GitHub message on the failed row', async () => {
    const fx = onboardFixture({ withConfig: true })
    writeRegistry(fx, ['octo/alpha', 'octo/beta'])
    fx.failLabel.add('octo/alpha')
    const r = await rig({ fx })
    const body = (await (await post(r, '/api/setup:apply-repo-setup', { rows: rowsFor('octo/alpha', 'octo/beta') })).json()) as { results: Array<{ repo: string; ok: boolean; message?: string }> }
    expect(body.results[0]).toMatchObject({ repo: 'octo/alpha', ok: false, message: expect.stringContaining('HTTP 403') })
    expect(body.results[1]).toMatchObject({ repo: 'octo/beta', ok: true })
  })

  it('answers 400 for a row of a repo the registry does not track', async () => {
    const fx = onboardFixture({ withConfig: true })
    writeRegistry(fx, ['octo/alpha'])
    const r = await rig({ fx })
    expect((await post(r, '/api/setup:apply-repo-setup', { rows: rowsFor('octo/beta') })).status).toBe(400)
  })
})

describe('setup choices, sign-in and first view', () => {
  it('records a declined app and an untracked repo in onboarding.json', async () => {
    const fx = onboardFixture({ withConfig: true })
    const r = await rig({ fx })
    expect((await post(r, '/api/setup:record-choice', { declinedApp: 'octo/alpha' })).status).toBe(200)
    expect((await post(r, '/api/setup:record-choice', { untracked: 'octo/beta' })).status).toBe(200)
    expect(JSON.parse(readFileSync(fx.ctx.onboardingPath, 'utf8'))).toMatchObject({ declinedApp: ['octo/alpha'], untracked: ['octo/beta'] })
    expect((await post(r, '/api/setup:record-choice', { declinedApp: '' })).status).toBe(400)
  })

  it('answers the relay user code of a sign-in, and 409 when the machine has no relay', async () => {
    const fx = onboardFixture({ withConfig: true })
    fx.ctx.relay = { url: 'https://relay.example', clientId: 'Iv1.x', sessionPath: join(fx.dir, 'relay-session.json') }
    const r = await rig({ fx, relayLogin: async (opts) => { opts.log?.('Open https://github.com/login/device and enter the code ABCD-1234'); return { login: 'octo' } } })
    const res = await post(r, '/api/setup:sign-in')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ verificationUri: 'https://github.com/login/device', userCode: 'ABCD-1234' })
    const none = await rig({ fx: onboardFixture({ withConfig: true }) })
    expect((await post(none, '/api/setup:sign-in')).status).toBe(409)
  })

  it('writes the first-view pref on the machine and answers the view and its URL', async () => {
    const r = await rig({ fx: onboardFixture({ withConfig: true }) })
    const res = await post(r, '/api/setup:apply-first-view')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ view: 'needs-me', url: '/' })
    expect(r.prefs.all()['picker.view']).toBe('needs-me')
  })
})

describe('GET /api/machine/{id}', () => {
  it('answers the theme T3 reports, null when the read fails, as GET /api/t3-theme does', async () => {
    expect(await (await (await rig()).call('/api/machine/t3-theme')).json()).toEqual({ theme: 'dracula' })
    expect(await (await (await rig({ readT3Theme: async () => null })).call('/api/machine/t3-theme')).json()).toEqual({ theme: null })
  })

  it('answers the Mac appearance as GET /api/host-appearance does', async () => {
    expect(await (await (await rig()).call('/api/machine/host-appearance')).json()).toEqual({ appearance: 'dark' })
    expect(await (await (await rig({ hostAppearance: async () => null })).call('/api/machine/host-appearance')).json()).toEqual({ appearance: null })
  })

  it('answers what Tailscale reads, and the error text of a failed read', async () => {
    expect(await (await (await rig()).call('/api/machine/tailnet-access')).json()).toEqual(READY)
    const failed = await (await rig({ tailnetAccess: async () => { throw new Error('boom') } })).call('/api/machine/tailnet-access')
    expect(failed.status).toBe(500)
    expect(((await failed.json()) as { message: string }).message).toBe('boom')
  })

  it('answers 404 for a record it does not hold', async () => {
    expect((await (await rig()).call('/api/machine/nothing')).status).toBe(404)
  })
})

describe('theme sync', () => {
  const tokenIn = (text: string): string => /token: (\S+)/.exec(text)?.[1] ?? ''
  const report = (r: Awaited<ReturnType<typeof rig>>, body: unknown) => fetch(`${r.base}/api/t3-theme-report`, { method: 'POST', headers: { origin: 'null', 'content-type': 'text/plain' }, body: JSON.stringify(body) })

  it('launches one setup thread on the machine and answers its id, with the hub report URL and a token in the brief', async () => {
    const r = await rig()
    const res = await post(r, '/api/machine:sync-theme')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ threadId: 'id-1' })
    expect(r.launched).toHaveLength(1)
    expect(r.launched[0]?.text).toContain(`${r.base}/api/t3-theme-report`)
    expect(tokenIn(r.launched[0]?.text ?? '')).not.toBe('')
  })

  it('is refused with 403 on a read-only hub, and launches nothing', async () => {
    const r = await rig({ allowCommands: false })
    expect((await post(r, '/api/machine:sync-theme')).status).toBe(403)
    expect(r.launched).toEqual([])
  })

  it('saves the report the frame posts without a bearer token, then answers its time at /api/machine/theme-setup and serves the rule', async () => {
    const r = await rig({ page: true })
    expect(await (await r.call('/api/machine/theme-setup')).json()).toEqual({ reportedAt: null })
    await post(r, '/api/machine:sync-theme')
    const res = await report(r, { token: tokenIn(r.launched[0]?.text ?? ''), vars: VARS })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(res.headers.get('access-control-allow-origin')).toBe('null')
    expect(await (await r.call('/api/machine/theme-setup')).json()).toEqual({ reportedAt: NOW.toISOString() })
    const css = await (await fetch(`${r.base}/theme.css`)).text()
    expect(css).toContain('html[data-theme="t3-synced"]{--pk-canvas:oklch(0.145 0 0)')
  })

  it('answers the frame preflight, 403 for an unknown token and 400 for a body with no vars', async () => {
    const r = await rig()
    const preflight = await fetch(`${r.base}/api/t3-theme-report`, { method: 'OPTIONS', headers: { origin: 'null' } })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-private-network')).toBe('true')
    expect((await report(r, { token: 'unknown', vars: VARS })).status).toBe(403)
    await post(r, '/api/machine:sync-theme')
    expect((await report(r, { token: tokenIn(r.launched[0]?.text ?? '') })).status).toBe(400)
  })

  it('refuses a report on a read-only hub', async () => {
    const r = await rig({ allowCommands: false })
    expect((await report(r, { token: 'x', vars: VARS })).status).toBe(403)
  })
})

describe('the shell the hub serves', () => {
  /** One request with a chosen `Host` header (fetch cannot set it): the page as a loopback visit or a tailnet visit sees it. */
  const get = (base: string, path: string, host: string, headers: Record<string, string> = {}): Promise<{ status: number; setCookie: string | undefined; text: string }> =>
    new Promise((resolve, reject) => {
      const url = new URL(base)
      const req = httpRequest({ hostname: url.hostname, port: url.port, path, method: 'GET', headers: { ...headers, host } }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, setCookie: res.headers['set-cookie']?.[0], text: Buffer.concat(chunks).toString('utf8') }))
      })
      req.on('error', reject)
      req.end()
    })
  const shell = async (r: Awaited<ReturnType<typeof rig>>, host: string): Promise<string> => {
    const login = await hubLogin(r.base, TOKEN)
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? ''
    return (await get(r.base, '/', host, { cookie })).text
  }

  it('carries the Mac appearance for a loopback visit and none for a tailnet host, as the bridge shell does', async () => {
    const r = await rig({ page: true })
    expect(await shell(r, `127.0.0.1:${new URL(r.base).port}`)).toContain('data-host-appearance="dark"')
    expect(await shell(r, 'beta.tailnet-example.ts.net')).not.toContain('data-host-appearance')
  })

  it('marks the shell synced once a report is saved', async () => {
    const r = await rig({ page: true })
    expect(await shell(r, '127.0.0.1')).not.toContain('data-t3-synced')
    await post(r, '/api/machine:sync-theme')
    await fetch(`${r.base}/api/t3-theme-report`, { method: 'POST', headers: { origin: 'null', 'content-type': 'text/plain' }, body: JSON.stringify({ token: /token: (\S+)/.exec(r.launched[0]?.text ?? '')?.[1], vars: VARS }) })
    expect(await shell(r, '127.0.0.1')).toContain('data-t3-synced')
  })

  it('serves the shell with no appearance and no synced theme while no agent is connected', async () => {
    const r = await rig({ page: true, agent: 'none' })
    const html = await shell(r, '127.0.0.1')
    expect(html).toContain('id="app"')
    expect(html).not.toContain('data-host-appearance')
    expect(html).not.toContain('data-t3-synced')
  })
})
