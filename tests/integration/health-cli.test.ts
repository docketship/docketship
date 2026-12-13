// docketship#5125: `docketship health` prints one line per component (store, relay, hub, machines) and exits 1 when the store, the hub or a configured relay is down.
// It asks the hub's `GET /api/system/health` first; with no answer it probes the store read-only and fetches the relay's `/health` itself.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { COMMANDS } from '../../src/cli/commands.js'
import { runHealth } from '../../src/cli/commands/health-cli.js'
import { READINESS_IDS } from '../../src/readiness/checks.js'
import { createSqliteStateStore } from '../../src/state/sqlite-state-store.js'
import { tmpDir } from '../helpers/tmp.js'

const HUB = 'https://hub.example'
const TOKEN = 'tok-secret-5125'
const NOW = Date.parse('2026-12-03T10:00:00.000Z')

const STORE_UP = { backend: 'sqlite', status: 'up', latencyMs: 3, lastOkAt: '2026-12-03T09:59:55.000Z', lastWriteAt: '2026-12-03T09:59:55.000Z', freeBytes: 8 * 1024 ** 3, path: '/data/hub.sqlite', reason: null }
const RELAY_UP = { configured: true, status: 'up', connected: true, connectedAt: '2026-12-03T08:00:00.000Z', lastDeliveryAt: '2026-12-03T09:55:00.000Z', deliveries: 12, repos: ['acme/app', 'acme/api'], sessionPath: '/home/me/.config/docketship/hub/relay-session', reason: null }
const RELAY_OFF = { configured: false, status: 'off', connected: false, connectedAt: null, lastDeliveryAt: null, deliveries: 0, repos: [], sessionPath: null, reason: null }

/** What the hub's `GET /api/system/health` carries that `docketship health` reads. */
const payload = (over: Record<string, unknown> = {}) => ({
  asOf: '2026-12-03T09:59:59.000Z',
  github: null,
  t3: [],
  environments: [],
  unreachable: [],
  environmentLabels: { m1: 'Mini' },
  down: [],
  tier: {},
  buildError: null,
  autoMergeNoPrRows: [],
  relay: RELAY_UP,
  store: STORE_UP,
  ...over,
})

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

interface Setup {
  /** The hub's `/api/system/health` answer; a function throws or answers as a test needs. */
  health?: () => Response | Promise<Response>
  /** The relay's `/health` answer. */
  relayHealth?: () => Response | Promise<Response>
  config?: Record<string, unknown> | null
  env?: Record<string, string>
}

function setup(opts: Setup = {}) {
  const dir = tmpDir('docketship-health-')
  const configPath = join(dir, 'config.json')
  if (opts.config !== null) {
    writeFileSync(configPath, JSON.stringify({ t3Url: 'http://127.0.0.1:3773', default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'approval-required', interactionMode: 'default' }, ...(opts.config ?? {}) }))
  }
  const fetched: Array<{ url: string; auth: string | null }> = []
  const run = async (argv: string[]) => {
    let out = ''
    let err = ''
    const code = await runHealth(argv, {
      env: { DOCKETSHIP_HUB_URL: HUB, DOCKETSHIP_API_TOKEN: TOKEN, ...opts.env },
      envFile: join(dir, 'no-env-file'),
      now: () => NOW,
      fetch: (async (url: string, init?: RequestInit) => {
        fetched.push({ url, auth: new Headers(init?.headers).get('authorization') })
        if (url === `${HUB}/api/system/health`) return (opts.health ?? (() => json(payload())))()
        if (url === `${HUB}/api/system`) return json({ ok: true, version: '1.2.3', policy: true, buildId: 'build-77' })
        if (url.endsWith('/health')) return (opts.relayHealth ?? (() => json({ ok: true, name: 'docketship-relay', version: '3', now: '2026-12-03T10:00:00.000Z', storage: 'ok' })))()
        return new Response('{}', { status: 404 })
      }) as typeof fetch,
      out: (text) => (out += text),
      err: (text) => (err += text),
    })
    return { code, out, err, lines: out.split('\n').filter((line) => line !== '') }
  }
  return { dir, configPath, fetched, run: (argv: string[] = []) => run(['--config', configPath, ...argv]) }
}

const lineOf = (lines: string[], name: string): string | undefined => lines.find((line) => line.replace(/^warning: /, '').startsWith(`${name} `))

describe('docketship health: the hub answers', () => {
  it('exits 0 with one line per component when every component is up', async () => {
    const { run, fetched } = setup()
    const result = await run()
    expect(result.code).toBe(0)
    expect(result.lines.map((line) => line.split(' ')[0])).toEqual(['store', 'relay', 'hub', 'machines'])
    expect(lineOf(result.lines, 'store')).toContain('up')
    expect(lineOf(result.lines, 'store')).toContain('sqlite /data/hub.sqlite')
    expect(lineOf(result.lines, 'relay')).toContain('2 repos')
    expect(lineOf(result.lines, 'hub')).toContain(HUB)
    expect(lineOf(result.lines, 'hub')).toContain('build-77')
    expect(lineOf(result.lines, 'machines')).toContain('Mini')
    expect(fetched.map((call) => call.url)).toContain(`${HUB}/api/system/health`)
    expect(fetched.every((call) => call.auth === `Bearer ${TOKEN}`)).toBe(true)
  })

  it('exits 1 and names the sqlite reason on the store line when the store is down', async () => {
    const down = { ...STORE_UP, status: 'down', reason: 'database is locked' }
    const { run } = setup({ health: () => json(payload({ store: down })) })
    const result = await run()
    expect(result.code).toBe(1)
    expect(lineOf(result.lines, 'store')).toContain('down')
    expect(lineOf(result.lines, 'store')).toContain('database is locked')
  })

  it('exits 1 when the configured relay is down, and prints its close reason', async () => {
    const down = { ...RELAY_UP, status: 'down', connected: false, connectedAt: null, reason: 'relay closed the connection: 1006' }
    const { run } = setup({ health: () => json(payload({ relay: down })) })
    const result = await run()
    expect(result.code).toBe(1)
    expect(lineOf(result.lines, 'relay')).toContain('down')
    expect(lineOf(result.lines, 'relay')).toContain('relay closed the connection: 1006')
  })

  it('exits 0 and prints `relay off` when no relay is configured', async () => {
    const { run } = setup({ health: () => json(payload({ relay: RELAY_OFF })) })
    const result = await run()
    expect(result.code).toBe(0)
    expect(result.lines).toContainEqual(expect.stringMatching(/^relay off/))
  })

  it('exits 0 with a warning line for a degraded component', async () => {
    const slow = { ...STORE_UP, status: 'degraded', reason: 'latency 900 ms is over 500 ms' }
    const { run } = setup({ health: () => json(payload({ store: slow })) })
    const result = await run()
    expect(result.code).toBe(0)
    expect(result.lines).toContainEqual(expect.stringMatching(/^warning: store degraded: .*latency 900 ms is over 500 ms/))
  })

  it('prints a hub build error as a warning and keeps exit 0', async () => {
    const { run } = setup({ health: () => json(payload({ buildError: 'GitHub answered 502' })) })
    const result = await run()
    expect(result.code).toBe(0)
    expect(result.lines).toContainEqual(expect.stringMatching(/^warning: hub degraded: .*GitHub answered 502/))
  })

  it('names each unreachable machine on the machines line without failing the exit code', async () => {
    const { run } = setup({ health: () => json(payload({ environmentLabels: { m1: 'Mini', m2: 'Studio' }, unreachable: [{ id: 'm2', label: 'Studio', reason: 'The agent is disconnected' }] })) })
    const result = await run()
    expect(result.code).toBe(0)
    expect(lineOf(result.lines, 'machines')).toContain('Mini')
    expect(lineOf(result.lines, 'machines')).toContain('Studio')
    expect(lineOf(result.lines, 'machines')).toContain('The agent is disconnected')
  })

  it('reads a store the hub reports down in its `down` list when the payload carries no store', async () => {
    const { run } = setup({ health: () => json(payload({ store: null, down: [{ id: 'store', reason: 'ECONNREFUSED 127.0.0.1:6390', since: '2026-12-03T09:00:00.000Z' }] })) })
    const result = await run()
    expect(result.code).toBe(1)
    expect(lineOf(result.lines, 'store')).toContain('ECONNREFUSED')
  })
})

describe('docketship health: the hub does not answer', () => {
  const sqliteFile = async (dir: string): Promise<string> => {
    const path = join(dir, 'hub.sqlite')
    const store = createSqliteStateStore({ path })
    // The probe reads the real clock (the ports clock), so the fixture's last write is the real now.
    await store.set('health:probe', { at: new Date().toISOString() })
    await store.close()
    return path
  }

  it('probes the store read-only and fetches the relay itself, prints both, and exits 1 for the hub', async () => {
    const t = setup({ health: () => Promise.reject(new Error('connect ECONNREFUSED')) })
    const path = await sqliteFile(t.dir)
    writeFileSync(t.configPath, JSON.stringify({ t3Url: 'http://127.0.0.1:3773', default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'approval-required', interactionMode: 'default' }, stateStore: { url: `sqlite:${path}` }, relay: { url: 'https://relay.example', clientId: 'Iv1.mine' } }))
    const result = await t.run()
    expect(result.code).toBe(1)
    expect(lineOf(result.lines, 'store')).toContain('up')
    expect(lineOf(result.lines, 'store')).toContain(path)
    expect(lineOf(result.lines, 'relay')).toContain('up')
    expect(lineOf(result.lines, 'hub')).toContain('down')
    expect(lineOf(result.lines, 'hub')).toContain('connect ECONNREFUSED')
    expect(lineOf(result.lines, 'machines')).toBeUndefined()
    expect(t.fetched.map((call) => call.url)).toContain('https://relay.example/health')
  })

  it('reads a missing sqlite file as a down store with the sqlite reason', async () => {
    const t = setup({ health: () => Promise.reject(new Error('connect ECONNREFUSED')), config: { stateStore: { url: `sqlite:/no/such/dir/hub.sqlite` } } })
    const result = await t.run()
    expect(result.code).toBe(1)
    expect(lineOf(result.lines, 'store')).toContain('down')
    expect(lineOf(result.lines, 'store')).toContain('/no/such/dir/hub.sqlite')
  })

  it('reads a relay whose /health answers 503 as down', async () => {
    const t = setup({ health: () => json({ message: 'nope' }, 502), relayHealth: () => json({ ok: false, name: 'docketship-relay', storage: 'error' }, 503), config: { relay: { url: 'https://relay.example', clientId: 'Iv1.mine' } } })
    const result = await t.run()
    expect(lineOf(result.lines, 'relay')).toContain('down')
    expect(lineOf(result.lines, 'relay')).toContain('503')
    expect(lineOf(result.lines, 'hub')).toContain('502')
    expect(result.code).toBe(1)
  })

  it('prints `relay off` for a config with no relay', async () => {
    const t = setup({ health: () => Promise.reject(new Error('connect ECONNREFUSED')) })
    const result = await t.run()
    expect(result.lines).toContainEqual(expect.stringMatching(/^relay off/))
    expect(t.fetched.some((call) => call.url.endsWith('/health') && !call.url.startsWith(HUB))).toBe(false)
  })

  it('prints a hub with no address configured as off', async () => {
    const t = setup({ env: { DOCKETSHIP_HUB_URL: '' } })
    const result = await t.run()
    expect(lineOf(result.lines, 'hub')).toContain('off')
    expect(t.fetched).toEqual([])
  })
})

describe('docketship health --json', () => {
  it('prints one object with exactly store, relay, hub, machines, checkedAt and results', async () => {
    const { run } = setup()
    const result = await run(['--json'])
    expect(result.code).toBe(0)
    const body = JSON.parse(result.out) as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['checkedAt', 'hub', 'machines', 'relay', 'results', 'store'])
    expect(body.checkedAt).toBe('2026-12-03T10:00:00.000Z')
    expect(body.store).toMatchObject({ status: 'up', backend: 'sqlite', path: '/data/hub.sqlite' })
    expect(body.relay).toMatchObject({ status: 'up', repos: ['acme/app', 'acme/api'] })
    expect(body.hub).toMatchObject({ status: 'up', url: HUB })
  })

  it('sets machines to null when the hub does not answer, and keeps the exit code', async () => {
    const { run } = setup({ health: () => Promise.reject(new Error('connect ECONNREFUSED')) })
    const result = await run(['--json'])
    expect(result.code).toBe(1)
    const body = JSON.parse(result.out) as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['checkedAt', 'hub', 'machines', 'relay', 'results', 'store'])
    expect(body.machines).toBeNull()
  })

  it('docketship#133: results holds one entry per id in READINESS_IDS; the components it read carry their status and the rest read n/a', async () => {
    const { run } = setup()
    const result = await run(['--json'])
    const body = JSON.parse(result.out) as { results: Record<string, { status: string; summary: string; fix: string | null }> }
    expect(Object.keys(body.results)).toEqual([...READINESS_IDS])
    expect(body.results.store).toMatchObject({ status: 'ok' })
    expect(body.results.relay).toMatchObject({ status: 'ok' })
    expect(body.results.hub).toMatchObject({ status: 'ok' })
    expect(body.results.machines).toMatchObject({ status: 'ok' })
    expect(body.results.node).toMatchObject({ status: 'n/a' })
  })

  it('docketship#133: a down store is a failed store result with a fix', async () => {
    const down = { ...STORE_UP, status: 'down', reason: 'database is locked' }
    const { run } = setup({ health: () => json(payload({ store: down })) })
    const result = await run(['--json'])
    expect(result.code).toBe(1)
    const body = JSON.parse(result.out) as { results: Record<string, { status: string; summary: string; fix: string | null }> }
    expect(body.results.store?.status).toBe('fail')
    expect(body.results.store?.summary).toContain('database is locked')
    expect(body.results.store?.fix).toEqual(expect.any(String))
  })
})

describe('docketship health: secrets', () => {
  it('prints neither the hub token nor a store URL with credentials', async () => {
    // Built in parts so tests/ keeps passing scripts/leak-scan.ts (the same shape tests/unit/leak-scan.test.ts uses).
    const urlWithCredentials = 'redis' + '://' + 'default:hunter2pw' + '@redis.example:6390'
    const down = () => Promise.reject(new Error(`connect ECONNREFUSED ${HUB} with Bearer ${TOKEN}`))
    for (const argv of [[], ['--json']]) {
      const t = setup({ health: down, config: { stateStore: { url: urlWithCredentials }, relay: { url: 'https://relay-user:relay-pw@relay.example', clientId: 'Iv1.mine' } } })
      const result = await t.run(argv)
      const all = result.out + result.err
      expect(all).not.toContain(TOKEN)
      expect(all).not.toContain('hunter2pw')
      expect(all).not.toContain('relay-pw')
      expect(all).toContain('store')
    }
  })

  it('prints no hub URL credentials', async () => {
    const t = setup({ env: { DOCKETSHIP_HUB_URL: 'https://owner:s3cretpw@hub.example' }, health: () => json(payload()) })
    const result = await t.run()
    expect(result.out + result.err).not.toContain('s3cretpw')
  })
})

describe('docketship health: registration', () => {
  it('is a command of the docketship binary', () => {
    expect(COMMANDS.map((command) => command.name)).toContain('health')
  })
})
