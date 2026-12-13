// docketship#5125: `docketship health [--json] [--hub <url>] [--config <path>]` prints one line per component (store, relay, hub, machines) and exits 1 when the store, the hub or a configured relay is down.
// It asks the hub's `GET /api/system/health` first. When the hub does not answer it opens the store read-only, runs `probeStore`, and fetches the configured relay's `/health` itself (docketship#5124),
// so the command still works when the hub is the broken piece. It repairs, restarts and reconfigures nothing, and it prints no token, no store URL and no session file.
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { parseCommandArgs } from '../args.js'
import { loadConfig, type Config } from '../../config/config.js'
import { hubTargetOf, readEnv, withEnvFile, type HubTargetSource } from '../../config/env-file.js'
import { ports } from '../../ports/index.js'
import { openStateStore } from '../../state/open-state-store.js'
import { probeStore, type StoreHealth } from '../../state/store-health.js'
import { errorMessage } from '../../util/errors.js'
import { failedChecks, runReadiness } from '../../readiness/checks.js'
import type { LiveComponent, LiveProbes } from '../../readiness/probes.js'

const USAGE = 'usage: docketship health [--json] [--hub <url>] [--config <path>]\n'

/** `up`, `degraded` and `down` come from the component itself; `off` is a component the install does not run (no relay, no hub address); `unknown` is one this command cannot read from here. */
type Status = 'up' | 'degraded' | 'down' | 'off' | 'unknown'

interface StoreLine {
  status: Status
  backend: string | null
  path: string | null
  latencyMs: number | null
  lastWriteAt: string | null
  freeBytes: number | null
  reason: string | null
}

interface RelayLine {
  status: Status
  configured: boolean
  /** Null where only the relay's own `/health` was read, which says nothing about this hub's connection. */
  connected: boolean | null
  repos: string[] | null
  lastDeliveryAt: string | null
  reason: string | null
}

interface HubLine {
  status: Status
  url: string | null
  buildId: string | null
  reason: string | null
}

interface MachinesLine {
  status: Status
  reporting: Array<{ id: string; label: string }>
  unreachable: Array<{ id: string; label: string; reason: string }>
}

/** The answer `--json` prints: these five keys and no others. `machines` is null when the hub did not answer. */
interface HealthReport {
  store: StoreLine
  relay: RelayLine
  hub: HubLine
  machines: MachinesLine | null
  checkedAt: string
}

interface HealthIo extends HubTargetSource {
  out(text: string): void
  err(text: string): void
  /** Default: `ports().env.fetch`. */
  fetch?: typeof fetch
  /** Default: the ports clock. */
  now?: () => number
}

const REQUEST_MS = 5_000

const StoreSchema = z.object({
  backend: z.string(),
  status: z.enum(['up', 'degraded', 'down']),
  latencyMs: z.number().nullable(),
  lastWriteAt: z.string().nullable(),
  freeBytes: z.number().nullable(),
  path: z.string().nullable(),
  reason: z.string().nullable(),
})

const RelaySchema = z.object({
  configured: z.boolean(),
  status: z.enum(['off', 'down', 'up']),
  connected: z.boolean(),
  lastDeliveryAt: z.string().nullable(),
  repos: z.array(z.string()),
  reason: z.string().nullable(),
})

/** The part of the hub's `PageHealth` this command reads. */
const HubHealthSchema = z.object({
  store: StoreSchema.nullable().optional(),
  relay: RelaySchema.nullable().optional(),
  down: z.array(z.object({ id: z.string(), reason: z.string() })).default([]),
  unreachable: z.array(z.object({ id: z.string(), label: z.string(), reason: z.string() })).default([]),
  environmentLabels: z.record(z.string(), z.string()).default({}),
  buildError: z.string().nullable().default(null),
})
type HubHealth = z.infer<typeof HubHealthSchema>

const RelayBodySchema = z.object({ ok: z.boolean(), version: z.string().optional(), storage: z.string().optional() })

/** Removes what a line must not carry: the hub token, and the `user:password@` of any URL. */
function scrubber(secrets: readonly string[]): (text: string) => string {
  return (text) => {
    let clean = text.replace(/(\w+:\/\/)[^/\s@]*@/g, '$1')
    for (const secret of secrets) if (secret !== '') clean = clean.split(secret).join('***')
    return clean
  }
}

/** A URL with its credentials dropped and no trailing slash. */
const withoutCredentials = (raw: string): string => {
  try {
    const url = new URL(raw)
    url.username = ''
    url.password = ''
    return url.toString().replace(/\/+$/, '')
  } catch {
    return raw.replace(/\/+$/, '')
  }
}

const ago = (at: string | null, now: number): string => {
  const seconds = at === null ? NaN : Math.round((now - Date.parse(at)) / 1000)
  if (!Number.isFinite(seconds)) return 'never'
  if (seconds < 90) return `${Math.max(seconds, 0)}s ago`
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)}m ago`
  return `${Math.round(seconds / 3600)}h ago`
}

const megabytes = (bytes: number): string => `${Math.floor(bytes / 1024 ** 2)} MB`

/** The store line of a `StoreHealth` the hub reported or this command probed. */
const storeOf = (health: StoreHealth | z.infer<typeof StoreSchema>): StoreLine => ({
  status: health.status,
  backend: health.backend,
  path: health.path,
  latencyMs: health.latencyMs,
  lastWriteAt: health.lastWriteAt,
  freeBytes: health.freeBytes,
  reason: health.reason,
})

const NO_STORE: StoreLine = { status: 'unknown', backend: null, path: null, latencyMs: null, lastWriteAt: null, freeBytes: null, reason: null }

const relayOf = (relay: z.infer<typeof RelaySchema>): RelayLine => ({ status: relay.status, configured: relay.configured, connected: relay.connected, repos: relay.repos, lastDeliveryAt: relay.lastDeliveryAt, reason: relay.reason })

/** The store, relay and machines lines from the payload the hub answered with. */
function fromHub(health: HubHealth): { store: StoreLine; relay: RelayLine; machines: MachinesLine; buildError: string | null } {
  const reportedDown = health.down.find((entry) => entry.id === 'store')
  const store: StoreLine =
    health.store !== null && health.store !== undefined
      ? storeOf(health.store)
      : reportedDown !== undefined
        ? { ...NO_STORE, status: 'down', reason: reportedDown.reason }
        : { ...NO_STORE, reason: 'the hub reports no probe for this store' }
  const relay: RelayLine = health.relay !== null && health.relay !== undefined ? relayOf(health.relay) : { status: 'off', configured: false, connected: null, repos: null, lastDeliveryAt: null, reason: null }
  const down = new Set(health.unreachable.map((machine) => machine.id))
  const reporting = Object.entries(health.environmentLabels).filter(([id]) => !down.has(id)).map(([id, label]) => ({ id, label }))
  const unreachable = health.unreachable.map(({ id, label, reason }) => ({ id, label, reason }))
  return { store, relay, machines: { status: unreachable.length === 0 ? 'up' : 'degraded', reporting, unreachable }, buildError: health.buildError }
}

/** The store as this command reads it: sqlite is opened read-only and probed; Redis and memory have nothing to probe from here. */
async function probeConfiguredStore(config: Config | undefined, configProblem: string | null): Promise<StoreLine> {
  const url = config?.stateStore?.url
  if (config === undefined) return { ...NO_STORE, reason: configProblem ?? 'no config' }
  if (url === undefined) return { ...NO_STORE, reason: 'the config names no stateStore' }
  if (!/^sqlite:/i.test(url)) return { ...NO_STORE, backend: /^rediss?:/i.test(url) ? 'redis' : 'memory', reason: 'only a sqlite store is probed without the hub' }
  const path = url.slice('sqlite:'.length)
  let store: ReturnType<typeof openStateStore> | undefined
  try {
    store = openStateStore(url, { readOnly: true })
    return storeOf(await probeStore(store, { backend: 'sqlite', path, readOnly: true }))
  } catch (error) {
    return { ...NO_STORE, status: 'down', backend: 'sqlite', path, reason: errorMessage(error) }
  } finally {
    await store?.close().catch(() => undefined)
  }
}

/** The relay's own `/health` (docketship#5124). It proves the relay and its storage answer; it says nothing about this hub's connection. */
async function probeConfiguredRelay(config: Config | undefined, get: typeof fetch): Promise<RelayLine> {
  const off: RelayLine = { status: 'off', configured: false, connected: null, repos: null, lastDeliveryAt: null, reason: null }
  const relay = config?.relay
  if (relay === undefined) return off
  const base = { ...off, configured: true }
  try {
    const res = await get(`${withoutCredentials(relay.url)}/health`, { signal: AbortSignal.timeout(REQUEST_MS) })
    const body = RelayBodySchema.safeParse(await res.json().catch(() => null))
    if (!res.ok || !body.success || !body.data.ok) return { ...base, status: 'down', reason: `the relay answered HTTP ${res.status}${body.success && body.data.storage !== undefined ? `, storage ${body.data.storage}` : ''}` }
    return { ...base, status: 'up', reason: body.data.version === undefined ? null : `relay version ${body.data.version}` }
  } catch (error) {
    return { ...base, status: 'down', reason: `the relay did not answer: ${errorMessage(error)}` }
  }
}

/** One GET to the hub with its bearer token. */
async function getHub(get: typeof fetch, url: string, token: string | undefined): Promise<Response> {
  return get(url, { headers: token === undefined ? {} : { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(REQUEST_MS) })
}

const detailOf = (report: HealthReport, now: number): { store: string; relay: string; hub: string; machines: string | null } => {
  const { store, relay, hub, machines } = report
  const storeFacts = [
    store.backend === null ? null : store.path === null ? store.backend : `${store.backend} ${store.path}`,
    store.latencyMs === null ? null : `latency ${store.latencyMs} ms`,
    store.lastWriteAt === null ? null : `last write ${ago(store.lastWriteAt, now)}`,
    store.freeBytes === null ? null : `${megabytes(store.freeBytes)} free`,
  ].filter((fact): fact is string => fact !== null)
  const relayFacts =
    relay.status === 'off'
      ? ['not configured']
      : [
          relay.connected === null ? null : relay.connected ? 'connected' : 'not connected',
          relay.repos === null ? null : `${relay.repos.length} ${relay.repos.length === 1 ? 'repo' : 'repos'}`,
          relay.connected === null ? null : `last delivery ${ago(relay.lastDeliveryAt, now)}`,
        ].filter((fact): fact is string => fact !== null)
  const hubFacts = [hub.url, hub.buildId === null ? null : `build ${hub.buildId}`].filter((fact): fact is string => fact !== null)
  const join_ = (facts: string[], reason: string | null): string => [facts.join(', '), reason].filter((part) => part !== '' && part !== null).join(': ')
  const reporting = machines?.reporting.map((machine) => machine.label) ?? []
  const unreachable = machines?.unreachable.map((machine) => `${machine.label} (${machine.reason})`) ?? []
  return {
    store: join_(storeFacts, store.reason),
    relay: join_(relayFacts, relay.reason),
    hub: join_(hubFacts, hub.reason),
    machines: machines === null ? null : [reporting.length === 0 ? null : `${reporting.join(', ')} reporting`, unreachable.length === 0 ? null : `unreachable: ${unreachable.join(', ')}`].filter((part) => part !== null).join('; ') || 'none reporting',
  }
}

/** One line per component: `<name> <status>: <detail>`; a degraded component's line starts with `warning: `. */
function linesOf(report: HealthReport, now: number): string[] {
  const detail = detailOf(report, now)
  const line = (name: string, status: Status, text: string | null): string => `${status === 'degraded' ? 'warning: ' : ''}${name} ${status}${text === null || text === '' ? '' : `: ${text}`}`
  return [
    line('store', report.store.status, detail.store),
    line('relay', report.relay.status, detail.relay),
    line('hub', report.hub.status, detail.hub),
    ...(report.machines === null ? [] : [line('machines', report.machines.status, detail.machines)]),
  ]
}

/** 0: the store, the hub and a configured relay are not down. 1: one is down, or a flag is wrong. */
export async function runHealth(argv: string[], io: HealthIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: { json: { type: 'boolean' }, hub: { type: 'string' } } }, io, USAGE)
  if (parsed === undefined) return 1
  const { configPath, values } = parsed
  const get = io.fetch ?? (ports().env.fetch as typeof fetch)
  const now = io.now ?? (() => ports().clock.now())

  const envFile = io.envFile ?? join(dirname(configPath), 'env')
  const found = hubTargetOf({ ...io, envFile }, () => ports().env.all())
  // A token without an address reads as no hub; an address without a token still gets asked, and the hub's 401 names the missing token.
  const address = values.hub ?? found?.url ?? readEnv(io.hub === undefined ? withEnvFile(io.env ?? ports().env.all(), envFile) : {}, 'HUB_URL')
  const token = found?.token
  const scrub = scrubber(token === undefined ? [] : [token])

  let hub: HubLine
  let answered: ReturnType<typeof fromHub> | null = null
  if (address === undefined || address === '') {
    hub = { status: 'off', url: null, buildId: null, reason: 'no hub configured: set DOCKETSHIP_HUB_URL, or pass --hub <url>' }
  } else {
    const base = withoutCredentials(address)
    try {
      const res = await getHub(get, `${base}/api/system/health`, token)
      if (!res.ok) {
        hub = { status: 'down', url: base, buildId: null, reason: `answered HTTP ${res.status}${res.status === 401 || res.status === 403 ? (token === undefined ? ' (no DOCKETSHIP_API_TOKEN is set)' : ' (the token was refused)') : ''}` }
      } else {
        const body = HubHealthSchema.safeParse(await res.json().catch(() => null))
        if (!body.success) {
          hub = { status: 'down', url: base, buildId: null, reason: 'answered a body that is not the hub health payload' }
        } else {
          answered = fromHub(body.data)
          const buildId = await getHub(get, `${base}/api/system`, token).then(async (r) => (r.ok ? z.object({ buildId: z.string().optional() }).safeParse(await r.json().catch(() => null)) : null), () => null)
          const id = buildId?.success === true ? (buildId.data.buildId ?? null) : null
          hub = answered.buildError === null ? { status: 'up', url: base, buildId: id, reason: null } : { status: 'degraded', url: base, buildId: id, reason: `build error: ${answered.buildError}` }
        }
      }
    } catch (error) {
      hub = { status: 'down', url: base, buildId: null, reason: errorMessage(error) }
    }
  }

  let store: StoreLine
  let relay: RelayLine
  let machines: MachinesLine | null = null
  if (answered !== null) {
    ;({ store, relay, machines } = answered)
  } else {
    let config: Config | undefined
    let configProblem: string | null = null
    try {
      config = loadConfig(configPath)
    } catch (error) {
      configProblem = errorMessage(error)
    }
    ;[store, relay] = await Promise.all([probeConfiguredStore(config, configProblem), probeConfiguredRelay(config, get)])
  }

  const checkedAt = new Date(now()).toISOString()
  const report: HealthReport = { store, relay, hub, machines, checkedAt }
  // docketship#133: the components are checks of the readiness list; `--json` also carries the list's results, keyed by id.
  const component = (line: { status: Status; reason: string | null }): LiveComponent => ({ status: line.status, reason: line.reason, data: line })
  const unreachable = machines?.unreachable.map((machine) => `${machine.label} (${machine.reason})`) ?? []
  const live: LiveProbes = {
    store: async () => component(store),
    relay: async () => component(relay),
    hub: async () => component(hub),
    machines: async () => (machines === null ? { status: 'unknown', reason: 'the hub did not answer', data: null } : { ...component({ status: machines.status, reason: unreachable.length === 0 ? null : `unreachable: ${unreachable.join(', ')}` }), data: machines }),
  }
  const readiness = await runReadiness({ live }, () => new Date(now()))
  // The text goes through the scrubber as a whole, so no reason a library wrote can carry the token or a URL's credentials.
  const text = values.json === true ? `${JSON.stringify({ ...report, results: readiness.results })}\n` : `${linesOf(report, now()).join('\n')}\n`
  io.out(scrub(text))
  return failedChecks(readiness).length > 0 ? 1 : 0
}

/** The `health` subcommand of `docketship`. */
export async function healthMain(argv: string[]): Promise<number> {
  return runHealth(argv, { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) })
}
