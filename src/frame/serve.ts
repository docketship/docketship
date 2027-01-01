// FRAME-3 (#1469): `docketship frame` is the LAN listener the wall frame opens (agent-health-frame-dashboard.md on branch t3/agent-health-frame-dashboard, not on develop, "Serving"). It binds
// 0.0.0.0, answers GET and HEAD only, and serves the dashboard bundle (`/`, `/assets/*`) and `/frame.json` from one origin, so the page needs
// no CORS header. It polls the hub every 15 s (#2364: the hub alone; the frame holds no bridge URL) and caches `buildFrame()`'s
// result; a client request reads the cache and never reaches the hub. FRAME-13 (#1727): the one write is `POST /autostart`, forwarded to the hub's
// `POST /api/limits:autostart`; every other route stays GET and HEAD only. #3325: the second forwarded verb is `POST /api/machines/{id}:probe`, and a POST
// to any other path answers 404. #3322: every route except `/probe` needs the kiosk token (read from
// `--token-file`): the first `GET /?k=<token>` sets an HttpOnly cookie and redirects to `/`, so the page URL no longer carries the token, and a later request
// holds the cookie (or sends `k`). `/frame.json` carries the needs-you titles of `home.needs.top`, so a request on the LAN without the token reads nothing.
import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir, hostname as osHostname } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import type { AddressInfo } from 'node:net'
import { DEFAULT_CONFIG_DIR, DEFAULT_STATE_DIR } from '../config/config.js'
import { hubSettings } from '../config/env-file.js'
import { ports } from '../ports/index.js'
import { errorMessage } from '../util/errors.js'
import type { AttentionRow } from '../core/attention.js'
import type { ScorecardDay } from '../core/scorecard.js'
import type { RunwayResponse } from '../usage/runway-response.js'
import { boardOf } from './board.js'
import { homeOf } from './home.js'
import type { EnvView } from '../../packages/hub/src/env-service.js'
import { buildFrame, DEFAULT_PACE_TARGET, environmentIdOf, type Frame, type FrameSources, type RunwayBody } from './build-frame.js'
import { previewMain } from './preview.js'
import { createProbeApp } from './probe.js'
import type { FrameTokens } from '../tokens/outlook.js'
import type { FrameSupply } from './supply.js'
import { createFrameVersions } from './versions.js'

const FRAME_PORT = 8975
export const FRAME_POLL_MS = 15_000
const HUB_TIMEOUT_MS = 5_000
/** The hub waits up to 10 s for an agent's reading (`PROBE_TIMEOUT_MS` in packages/hub/src/machine-service.ts), so the forward waits a little longer. */
const HUB_PROBE_TIMEOUT_MS = 15_000
/** A poll read waits this long: on 2026-11-04 Studio's load average was 53 and a rows read took 50 s, so a 5 s limit left the frame at 503 for good. */
const HUB_POLL_TIMEOUT_MS = 90_000
const READ_ONLY = 'GET, HEAD'
const AUTOSTART_PATH = '/autostart'
const MACHINES_PREFIX = '/api/machines/'
const PROBE_SUFFIX = ':probe'
const PREVIEW_PATH = '/preview'
const PREVIEW_MAX_BYTES = 2 * 1024 * 1024
/** The builds a frame can go back to (reqts/frame-loader.md). */
const DEFAULT_KEEP_DIR = join(DEFAULT_STATE_DIR, 'frame-builds')
/** #3322: the cookie the first `/?k=<token>` load sets; its value is the kiosk token. */
const COOKIE_NAME = 'docketship-frame'
const COOKIE_MAX_AGE_S = 365 * 24 * 60 * 60
/** The form on the 401 page takes this many leading characters of the token. */
const PAIR_CODE_LENGTH = 5
const DEFAULT_TOKEN_FILE = join(homedir(), '.config', 'docketship', 'frame-token')

/** Constant-time compare on equal-length buffers; a length mismatch is a mismatch without comparing. */
function tokenMatches(expected: string, given: unknown): boolean {
  if (expected === '' || typeof given !== 'string') return false
  const a = Buffer.from(expected)
  const b = Buffer.from(given)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** #3325: the machine id of `/api/machines/{id}:probe`, or null for any other path. An id holds the characters a hostname does. */
function probeTarget(path: string): string | null {
  if (!path.startsWith(MACHINES_PREFIX) || !path.endsWith(PROBE_SUFFIX)) return null
  const id = path.slice(MACHINES_PREFIX.length, -PROBE_SUFFIX.length)
  return /^[A-Za-z0-9._-]+$/.test(id) ? id : null
}

/** The bundle sits beside the CLI bundle, at `<outDir>/frame/`, the way `templates/` does (tsup.config.ts). */
const DEFAULT_ASSETS_DIR = fileURLToPath(new URL('./frame/', import.meta.url))

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** Checks the fields `buildFrame()` iterates; a body without them fails the poll instead of throwing inside `buildFrame()`. */
function isRowsBody(value: unknown): value is FrameSources['rows'] {
  return isRecord(value) && Array.isArray(value.rows) && isRecord(value.health) && typeof value.health.asOf === 'string' && Array.isArray(value.health.unreachable) && isRecord(value.health.environmentLabels)
}

function isActivityBody(value: unknown): value is FrameSources['activity'] {
  return isRecord(value) && Array.isArray(value.machines)
}

/** #3326: the body of the hub's `/api/runway?series=24h`; a body of any other shape leaves the frame's runway null, so `runwayOf()` never reads a malformed point. */
function isRunwayBody(value: unknown): value is RunwayBody {
  if (!isRecord(value) || !Array.isArray(value.accounts) || !isRecord(value.series)) return false
  const accountsOk = value.accounts.every((a: unknown) => isRecord(a) && typeof a.key === 'string' && typeof a.label === 'string' && typeof a.kind === 'string')
  const pointsOk = Object.values(value.series).every((points: unknown) => Array.isArray(points) && points.every((p: unknown) => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])))
  return accountsOk && pointsOk
}

/** reqts/frame-summary-screen.md: the parts of the hub's `GET /api/runway` body the board reads (`RunwayResponse`); any other shape leaves the board's runway null. */
function isRunwayResponse(value: unknown): value is RunwayResponse {
  if (!isRecord(value) || !Array.isArray(value.accounts) || !Array.isArray(value.signInProblems) || !isRecord(value.pool) || !isRecord(value.pool.launches)) return false
  // docketship#5091: the headline's capacity figure (`capacityMargin`) reads `reserve.accounts` and `pool.inputs`; a body without them would throw inside the poll and freeze the whole frame.
  if (!isRecord(value.reserve) || !Array.isArray(value.reserve.accounts) || !isRecord(value.pool.inputs)) return false
  return value.accounts.every((a: unknown) => isRecord(a) && typeof a.key === 'string' && typeof a.label === 'string' && typeof a.kind === 'string' && Array.isArray(a.sources) && Array.isArray(a.windows))
}

/** FRAME-10 (#1724): the body of `/api/frame/closes`; a body of any other shape leaves the frame's pace null. */
function closesOf(value: unknown): Array<{ closedAt: string }> | null {
  if (!isRecord(value) || !Array.isArray(value.closes)) return null
  const closes: Array<{ closedAt: string }> = []
  for (const item of value.closes) {
    if (!isRecord(item) || typeof item.closedAt !== 'string') return null
    closes.push({ closedAt: item.closedAt })
  }
  return closes
}

/** FRAME-16 (#1730): the pause times in the `limits` of `/api/limits/usage`; a block that is not an object or a time that is not a string reads as not paused. */
function limitsOf(limits: Record<string, unknown>): NonNullable<FrameSources['limits']> {
  const pausedAt = (block: unknown): { autostartPausedAt?: string } => (isRecord(block) && typeof block.autostartPausedAt === 'string' ? { autostartPausedAt: block.autostartPausedAt } : {})
  return { machine: pausedAt(limits.machine), total: pausedAt(limits.total) }
}

/** #3322: the fields `homeOf()` reads from `GET /api/env`; a body without them leaves `home` null. */
function isEnvBody(value: unknown): value is Pick<EnvView, 'machines' | 'chips' | 'ci' | 'workLeft'> {
  return isRecord(value) && Array.isArray(value.machines) && Array.isArray(value.chips) && Array.isArray(value.ci) && isRecord(value.workLeft) && Array.isArray(value.workLeft.epics)
}

/** #3322: the repos of `GET /api/autostart-repos`, the list the home reads bugs for; null for a body of any other shape. */
function reposOf(value: unknown): string[] | null {
  if (!isRecord(value) || !Array.isArray(value.repos)) return null
  return value.repos.flatMap((item) => (isRecord(item) && typeof item.repo === 'string' ? [item.repo] : []))
}

/** #3322: the needs-you rows among the hub's rows, as the home reads them from `GET /api/rows?section=needs-you`. */
function needsRowsOf(rows: FrameSources['rows']['rows']): AttentionRow[] {
  return rows
    .filter((row) => isRecord(row.presentation) && row.presentation.section === 'needs-you')
    .map((row) => ({ repo: row.repo, title: row.title, key: row.key, kind: row.kind, state: row.state, closes: row.closes, presentation: row.presentation, ...(row.updatedAt === null ? {} : { updatedAt: row.updatedAt }), ...(typeof row.threadUrl === 'string' ? { threadUrl: row.threadUrl } : {}) }))
}

function isSupplyBody(value: unknown): value is FrameSupply {
  return isRecord(value) && typeof value.queue === 'number' && typeof value.closesPerHour === 'number' && typeof value.autostartFull === 'boolean' && isRecord(value.startsToday)
}

function isTokensBody(value: unknown): value is FrameTokens {
  return isRecord(value) && Array.isArray(value.accounts) && typeof value.sevenDayWarning === 'boolean' && 'burnPctPerH' in value && 'tokensLastTo' in value
}

async function fetchHubJson(url: string, init?: FetchJsonInit): Promise<unknown> {
  const res = await ports().env.fetch(url, { signal: AbortSignal.timeout(HUB_POLL_TIMEOUT_MS), ...(init?.headers === undefined ? {} : { headers: init.headers }) })
  if (!res.ok) throw new Error(`${url} answered ${res.status}`)
  return res.json()
}

interface FetchJsonInit {
  headers?: Record<string, string>
}

/** #2113, #2364: the hub the frame reads everything from and writes the autostart pause to. The token is the hub's bearer token and is sent only to `url`. */
interface FrameHub {
  url: string
  token: string
}

/** The hub caps one rows page at 5000 (`packages/hub/src/rows-service.ts`); a larger set is read in pages. */
const HUB_PAGE_SIZE = 5000

interface FramePollerOptions {
  /** #2364: rows, health, activity, supply, tokens, limits and closes all come from the hub. */
  hub: FrameHub
  localLabel: string
  pollMs: number
  now?: () => Date
  /** FRAME-10 (#1724): stories per day the pace is measured against. Default 45. */
  paceTarget?: number
  /** Local minus UTC in minutes; default the host's offset at each poll. */
  tzOffsetMin?: number
  fetchJson?: (url: string, init?: FetchJsonInit) => Promise<unknown>
}

interface FramePoller {
  /** The last frame a poll built, or null before the first poll succeeds. */
  latest(): Frame | null
  pollOnce(): Promise<void>
  /** Runs the first poll now, then one poll every `pollMs` after each poll ends; resolves when the first poll ends. */
  start(): Promise<void>
  stop(): void
}

export function createFramePoller(opts: FramePollerOptions): FramePoller {
  const now = opts.now ?? (() => new Date(ports().clock.now()))
  const fetchJson = opts.fetchJson ?? fetchHubJson
  let frame: Frame | null = null
  let failing = false
  let timer: NodeJS.Timeout | undefined
  let running = false

  const hubInit = { headers: { authorization: `Bearer ${opts.hub.token}` } }
  const hubJson = (path: string): Promise<unknown> => fetchJson(`${opts.hub.url}${path}`, hubInit)

  /** #2113: every row of the hub's `GET /api/rows` and its `GET /api/system/health`, as the bridge's `/api/rows` body had them. */
  async function hubRows(): Promise<unknown> {
    const readRows = async (): Promise<unknown[]> => {
      const rows: unknown[] = []
      for (;;) {
        const page = await hubJson(`/api/rows?%24limit=${HUB_PAGE_SIZE}&%24skip=${rows.length}`)
        if (!isRecord(page) || !Array.isArray(page.data)) throw new Error('hub /api/rows body has no data array')
        rows.push(...page.data)
        if (page.data.length === 0 || typeof page.total !== 'number' || rows.length >= page.total) return rows
      }
    }
    const [rows, health] = await Promise.all([readRows(), hubJson('/api/system/health')])
    return { rows, health }
  }

  /** docketship#3517: `GET /api/limits/usage?machine=<name>` for every machine of `/api/env` except the frame's own (`localId`), whose pause the unnamed read carries. */
  async function machineLimitsOf(names: readonly string[]): Promise<Record<string, { autostartPausedAt?: string }>> {
    const localId = environmentIdOf(opts.localLabel)
    const reads = await Promise.all(names.filter((name) => environmentIdOf(name) !== localId).map(async (name) => {
      const body = await hubJson(`/api/limits/usage?machine=${encodeURIComponent(name)}`).catch(() => null)
      return isRecord(body) && isRecord(body.limits) ? ([name, limitsOf(body.limits).machine ?? {}] as const) : null
    }))
    return Object.fromEntries(reads.filter((read) => read !== null))
  }

  async function pollOnce(): Promise<void> {
    try {
      // FRAME-11 (#1725): a failed supply fetch leaves `supply: null` and fails nothing else.
      const supplyBody = hubJson('/api/frame/supply').catch(() => null)
      // FRAME-14 (#1728): a failed tokens fetch (503 while cswap cannot run) leaves the token fields null and fails nothing else.
      const tokensBody = hubJson('/api/frame/tokens').catch(() => null)
      // FRAME-16 (#1730): a failed limits fetch leaves `autostart: null`, which hides the page's pause controls, and fails nothing else.
      const limitsBody = hubJson('/api/limits/usage').catch(() => null)
      // #3322: a failed env read leaves `home: null`; a failed bug read counts no bugs for that repo. Neither fails the poll.
      const envBody = hubJson('/api/env').catch(() => null)
      // #3326: a failed runway read leaves `runway: null` and fails nothing else.
      const runwayBody = hubJson('/api/runway?series=24h').catch(() => null)
      // docketship#5091: the Moving block's quality line reads the scorecard; a failed or misshapen read leaves the line out and fails nothing else.
      const scorecardBody = hubJson('/api/scorecard?days=15').catch(() => null)
      const bugsBody = hubJson('/api/autostart-repos').then(
        async (body) => {
          const repos = reposOf(body) ?? []
          const lists = await Promise.all(repos.map((repo) => hubJson(`/api/bugs?repo=${encodeURIComponent(repo)}`).then((list) => (isRecord(list) && Array.isArray(list.listed) ? list.listed.length : 0), () => 0)))
          return lists.reduce((sum, n) => sum + n, 0)
        },
        () => 0,
      )
      // #3398: the home's Needs you card counts the open ask cards; a failed or misshapen read counts none and fails nothing else.
      const asksBody = hubJson('/api/asks').then((body) => (Array.isArray(body) ? body.length : 0), () => 0)
      const [rows, activity] = await Promise.all([hubRows(), hubJson('/api/system/activity')])
      const supplyRaw = await supplyBody
      const supply = isSupplyBody(supplyRaw) ? supplyRaw : null
      const tokensRaw = await tokensBody
      const tokens = isTokensBody(tokensRaw) ? tokensRaw : null
      const limitsRaw = await limitsBody
      const limits = isRecord(limitsRaw) && isRecord(limitsRaw.limits) ? limitsOf(limitsRaw.limits) : null
      if (!isRowsBody(rows)) throw new Error('the hub rows and health have no rows array, health.asOf string, health.unreachable array and health.environmentLabels object')
      if (!isActivityBody(activity)) throw new Error('hub /api/system/activity body has no machines array')
      const env = await envBody
      const runwayRaw = await runwayBody
      const runway = isRunwayBody(runwayRaw) ? runwayRaw : null
      const bugs = await bugsBody
      const asks = await asksBody
      const home = isEnvBody(env) ? homeOf({ env, needsRows: needsRowsOf(rows.rows), bugs, asks }) : null
      const at = now()
      const scorecardRaw = await scorecardBody
      const scorecard = isRecord(scorecardRaw) && Array.isArray(scorecardRaw.rows) ? (scorecardRaw.rows as ScorecardDay[]) : null
      const board = isEnvBody(env) ? boardOf({ env, runway: isRunwayResponse(runwayRaw) ? runwayRaw : null, needsRows: needsRowsOf(rows.rows), bugs, asks, scorecard, now: at }) : null
      // FRAME-10 (#1724): the pace needs the closes; a closes fetch that fails leaves `pace` null and does not fail the poll.
      const closes = await hubJson('/api/frame/closes').then(closesOf, () => null)
      // docketship#3517: each other machine's pause is one named read of the usage body; a failed read leaves that machine out.
      const machineLimits = isEnvBody(env) ? await machineLimitsOf(env.machines.map((m) => m.machine)) : {}
      frame = buildFrame({ now: at, localLabel: opts.localLabel, rows, activity, supply, tokens, limits, machineLimits, closes, home, runway, board, paceTarget: opts.paceTarget ?? DEFAULT_PACE_TARGET, tzOffsetMin: opts.tzOffsetMin ?? -at.getTimezoneOffset() })
      if (failing) console.log('frame: the hub answers again')
      failing = false
    } catch (error) {
      // The last frame stays: its `asOf` tells the page how stale it is. One line per outage, not one per poll.
      if (!failing) console.warn(`frame: the hub poll failed, serving the last frame: ${errorMessage(error)}`)
      failing = true
    }
  }

  async function loop(): Promise<void> {
    await pollOnce()
    if (running) timer = setTimeout(() => void loop(), opts.pollMs)
  }

  return {
    latest: () => frame,
    pollOnce,
    start: () => {
      running = true
      return loop()
    },
    stop: () => {
      running = false
      if (timer !== undefined) clearTimeout(timer)
    },
  }
}

/** The file `/assets/<rest>` names under `<assetsDir>/assets`, or null for a path that leaves that directory. */
function assetPath(assetsDir: string, rawRest: string): string | null {
  let rest: string
  try {
    rest = decodeURIComponent(rawRest)
  } catch {
    return null
  }
  const root = resolve(assetsDir, 'assets')
  const file = resolve(root, rest)
  return rest.includes('\0') || !file.startsWith(root + sep) ? null : file
}

async function readFileOrNull(file: string): Promise<Buffer | null> {
  try {
    return await readFile(file)
  } catch {
    return null
  }
}

interface FrameAppDeps {
  latest(): Frame | null
  assetsDir: string
  /** Where the last few builds stay for a fallback; absent: only the current one is served. */
  keepDir?: string
  /** Epoch ms; default the ports clock. */
  now?: () => number
  /** The kiosk token; unset or empty rejects every POST with 403. */
  token?: string
  /** The hub `POST /autostart` forwards to. */
  hub?: FrameHub
  /** The environment id of the machine this listener fronts (`studio`). */
  localEnvId?: string
}

export function createFrameApp(deps: FrameAppDeps): Hono {
  const app = new Hono()
  const versions = createFrameVersions({ assetsDir: deps.assetsDir, ...(deps.keepDir === undefined ? {} : { keepDir: deps.keepDir }), now: deps.now ?? (() => ports().clock.now()), log: (line) => console.warn(line) })
  // Every path is read-only except the two forwarded verbs and the preview, so a write verb is refused before routing: a POST to any other path answers 404 (#3325), any other write verb 405.
  // Hono answers HEAD from the GET handler and drops the body.
  app.use('*', async (c, next) => {
    if (c.req.path === PREVIEW_PATH && (c.req.method === 'POST' || c.req.method === 'DELETE')) return next()
    if (c.req.method === 'POST') {
      if (c.req.path === AUTOSTART_PATH || probeTarget(c.req.path) !== null) return next()
      return c.text('not found', 404)
    }
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return c.text('method not allowed', 405, { Allow: READ_ONLY })
    await next()
  })
  app.route('/', createProbeApp())

  // #3322: every route below `/probe` needs the kiosk credential: the cookie, or `k` in the query. A `/?k=<token>` load sets the cookie and redirects to `/`,
  // so the page URL no longer carries the token. `POST /autostart` answers its own 403 (the cookie, or `k` in the body).
  app.use('*', async (c, next) => {
    if (c.req.path === AUTOSTART_PATH) return next()
    const token = deps.token ?? ''
    if (tokenMatches(token, getCookie(c, COOKIE_NAME))) return next()
    const given = c.req.query('k')
    // The token's first PAIR_CODE_LENGTH characters also open `/`, for a touch keyboard; the cookie still holds the full token.
    const shortCode = c.req.path === '/' && tokenMatches(token.slice(0, PAIR_CODE_LENGTH), given)
    if (shortCode || tokenMatches(token, given)) {
      if (c.req.path !== '/') return next()
      setCookie(c, COOKIE_NAME, token, { httpOnly: true, sameSite: 'Strict', path: '/', maxAge: COOKIE_MAX_AGE_S })
      return c.redirect('/', 302)
    }
    // A frame whose saved URL lacks the token reloads into `/`, so `/` names the fix on screen; every other route stays JSON.
    if (c.req.path === '/' && c.req.method === 'GET') return c.html(TOKEN_MISSING_HTML, 401, { 'Cache-Control': 'no-store' })
    return c.json({ error: 'the kiosk credential is missing or wrong' }, 401, { 'Cache-Control': 'no-store' })
  })

  app.post(AUTOSTART_PATH, async (c) => {
    const body: unknown = await c.req.json().catch(() => null)
    const token = deps.token ?? ''
    if (!isRecord(body) || !(tokenMatches(token, getCookie(c, COOKIE_NAME)) || tokenMatches(token, body.k))) return c.json({ error: 'forbidden' }, 403)
    if (typeof body.scope !== 'string' || typeof body.paused !== 'boolean') return c.json({ error: 'body needs scope (string) and paused (boolean)' }, 400)
    // #3325: 'all' pauses every machine, the frame's own machine is the hub's default machine, and any other machine the frame lists is named in `machine`.
    let write: { scope: 'machine' | 'total'; machine?: string }
    if (body.scope === 'all') write = { scope: 'total' }
    else if (body.scope === deps.localEnvId) write = { scope: 'machine' }
    else if (deps.latest()?.environments.some((e) => e.id === body.scope) === true) write = { scope: 'machine', machine: body.scope }
    else return c.json({ error: `unknown environment ${body.scope}` }, 400)
    try {
      if (deps.hub === undefined) return c.json({ error: 'the frame has no hub to forward the pause to' }, 502)
      const res = await ports().env.fetch(`${deps.hub.url}/api/limits:autostart`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${deps.hub.token}` },
        body: JSON.stringify({ ...write, paused: body.paused }),
        signal: AbortSignal.timeout(HUB_TIMEOUT_MS),
      })
      return new Response(await res.text(), { status: res.status, headers: { 'Content-Type': res.headers.get('content-type') ?? 'application/json', 'Cache-Control': 'no-store' } })
    } catch (error) {
      return c.json({ error: `the hub did not answer: ${errorMessage(error)}` }, 502)
    }
  })

  // #3325: Check health. The hub answers the machine's reading, or its own 404 for a machine it does not know.
  app.post(`${MACHINES_PREFIX}:target`, async (c) => {
    const machineId = probeTarget(c.req.path)
    if (machineId === null) return c.text('not found', 404)
    try {
      if (deps.hub === undefined) return c.json({ error: 'the frame has no hub to forward the probe to' }, 502)
      const res = await ports().env.fetch(`${deps.hub.url}${MACHINES_PREFIX}${encodeURIComponent(machineId)}${PROBE_SUFFIX}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${deps.hub.token}` },
        body: '{}',
        signal: AbortSignal.timeout(HUB_PROBE_TIMEOUT_MS),
      })
      return new Response(await res.text(), { status: res.status, headers: { 'Content-Type': res.headers.get('content-type') ?? 'application/json', 'Cache-Control': 'no-store' } })
    } catch (error) {
      return c.json({ error: `the hub did not answer: ${errorMessage(error)}` }, 502)
    }
  })

  app.get('/frame.json', async (c) => {
    const frame = deps.latest()
    if (frame === null) return c.json({ error: 'no frame yet: the first hub poll has not succeeded' }, 503, { 'Cache-Control': 'no-store' })
    // A page from before the loader reloads when this id changes; the loader reads /version.
    const bundle = (await versions.live()) ?? undefined
    return c.json(bundle === undefined ? frame : { ...frame, bundle }, 200, { 'Cache-Control': 'no-store' })
  })

  const serveFile = async (file: string | null) => {
    const body = file === null ? null : await readFileOrNull(file)
    if (file === null || body === null) return new Response('not found', { status: 404 })
    return new Response(new Uint8Array(body), { headers: { 'Content-Type': CONTENT_TYPES[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' } })
  }

  // reqts/frame-loader.md: `/` holds the loader, which asks /version which build to run and loads it from the build's own address.
  app.get('/', async () => {
    const res = await serveFile(join(deps.assetsDir, 'index.html'))
    res.headers.set('Cache-Control', 'no-store')
    return res
  })
  app.get('/assets/*', (c) => serveFile(assetPath(deps.assetsDir, c.req.path.slice('/assets/'.length))))
  app.get('/version', async (c) => c.json({ bundle: await versions.current() }, 200, { 'Cache-Control': 'no-store' }))
  app.get('/b/:id/:file{app\\.(?:js|css)}', async (c) => {
    const build = await versions.build(c.req.param('id'))
    if (build === null) return c.text('not found', 404, { 'Cache-Control': 'no-store' })
    const file = c.req.param('file')
    return c.body(file === 'app.js' ? build.js : build.css, 200, { 'Content-Type': CONTENT_TYPES[extname(file)] ?? 'text/plain', 'Cache-Control': 'public, max-age=31536000, immutable' })
  })
  app.post(PREVIEW_PATH, async (c) => {
    const raw = await c.req.text()
    if (Buffer.byteLength(raw) > PREVIEW_MAX_BYTES) return c.json({ error: 'a preview holds at most 2 MB' }, 413)
    let body: unknown
    try {
      body = JSON.parse(raw)
    } catch {
      body = null
    }
    if (!isRecord(body) || typeof body.js !== 'string' || body.js === '' || typeof body.css !== 'string') return c.json({ error: 'body needs js and css (strings)' }, 400)
    return c.json({ bundle: versions.preview({ js: body.js, css: body.css }) })
  })
  app.delete(PREVIEW_PATH, (c) => {
    versions.endPreview()
    return c.json({ ok: true })
  })
  return app
}

interface FrameServerOptions {
  port: number
  hostname: string
  /** #2364: the hub the poller reads from and the autostart pause goes to. */
  hub: FrameHub
  assetsDir: string
  localLabel: string
  pollMs?: number
  paceTarget?: number
  tzOffsetMin?: number
  token?: string
  keepDir?: string
  /** The poller's clock; default the ports clock. A test moves it instead of waiting on the wall clock. */
  now?: () => Date
}

interface FrameServer {
  port: number
  close(): Promise<void>
}

/** Starts the poller, waits for its first poll, then listens. A hub that is down at start leaves `/frame.json` at 503 until a poll succeeds. */
export async function startFrameServer(opts: FrameServerOptions): Promise<FrameServer> {
  const poller = createFramePoller({ hub: opts.hub, localLabel: opts.localLabel, pollMs: opts.pollMs ?? FRAME_POLL_MS, ...(opts.paceTarget === undefined ? {} : { paceTarget: opts.paceTarget }), ...(opts.tzOffsetMin === undefined ? {} : { tzOffsetMin: opts.tzOffsetMin }), ...(opts.now === undefined ? {} : { now: opts.now }) })
  await poller.start()
  const app = createFrameApp({ latest: poller.latest, assetsDir: opts.assetsDir, hub: opts.hub, localEnvId: environmentIdOf(opts.localLabel), ...(opts.token === undefined ? {} : { token: opts.token }), ...(opts.keepDir === undefined ? {} : { keepDir: opts.keepDir }) })
  return new Promise((resolveServer) => {
    const server = serve({ fetch: app.fetch, port: opts.port, hostname: opts.hostname }, (info: AddressInfo) => {
      resolveServer({
        port: info.port,
        close: () => {
          poller.stop()
          return new Promise<void>((done) => server.close(() => done()))
        },
      })
    })
  })
}

const USAGE = 'usage: docketship frame [--port <n>] [--hub <url>] [--hub-token-file <path>] [--assets <dir>] [--pace-target <n>] [--token-file <path>]\n       docketship frame preview [--to <http://host:8975>] [--token-file <path>]\n'

function flagValue(argv: string[], flag: string): string | undefined | null {
  const at = argv.indexOf(flag)
  if (at === -1) return undefined
  const value = argv[at + 1]
  return value === undefined || value.startsWith('--') ? null : value
}

/** #2113, #2364: where the frame reads from. `hubArg` and `hubTokenFile` (a flag) win over the process environment, which wins over `envFile`. */
export function resolveFrameHub(opts: { hubArg: string | undefined; hubTokenFile: string | undefined; envFile: string }): { ok: true; hub: FrameHub } | { ok: false; message: string } {
  const fromEnv = hubSettings(ports().env.all(), opts.envFile)
  let token = fromEnv?.token ?? ''
  if (opts.hubTokenFile !== undefined) {
    try {
      token = readFileSync(opts.hubTokenFile, 'utf8').trim()
    } catch {
      return { ok: false, message: `cannot read the hub token file ${opts.hubTokenFile}` }
    }
  }
  const url = (opts.hubArg ?? fromEnv?.url ?? '').replace(/\/+$/, '')
  if (url === '' || token === '') return { ok: false, message: `everything comes from the hub; pass --hub <url> and --hub-token-file <path>, or set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN in the environment or in ${opts.envFile}` }
  return { ok: true, hub: { url, token } }
}

/** The `frame` subcommand: binds 0.0.0.0 so the frame reaches it over the LAN, and runs until killed. */
export async function frameMain(argv: string[], io: { out(text: string): void; err(text: string): void; envFile?: string }): Promise<number> {
  if (argv[0] === 'preview') {
    const hub = hubSettings(ports().env.all(), io.envFile ?? join(DEFAULT_CONFIG_DIR, 'env'))
    return previewMain(argv.slice(1), { ...io, fetch: ports().env.fetch, hubUrl: hub?.url ?? null, port: FRAME_PORT, cwd: process.cwd() })
  }
  const known = new Set(['--port', '--hub', '--hub-token-file', '--assets', '--pace-target', '--token-file'])
  const stray = argv.filter((arg, i) => !known.has(arg) && !known.has(argv[i - 1] ?? ''))
  const portArg = flagValue(argv, '--port')
  const hubArg = flagValue(argv, '--hub')
  const hubTokenArg = flagValue(argv, '--hub-token-file')
  const assetsArg = flagValue(argv, '--assets')
  const paceArg = flagValue(argv, '--pace-target')
  const tokenArg = flagValue(argv, '--token-file')
  const port = portArg === undefined ? FRAME_PORT : Number(portArg)
  const paceTarget = paceArg === undefined || paceArg === null ? DEFAULT_PACE_TARGET : Number(paceArg)
  if (stray.length > 0 || portArg === null || hubArg === null || hubTokenArg === null || assetsArg === null || paceArg === null || tokenArg === null || !Number.isInteger(port) || port < 0 || port > 65535 || !(paceTarget > 0)) {
    io.err(USAGE)
    return 2
  }
  let token = ''
  try {
    token = readFileSync(tokenArg ?? DEFAULT_TOKEN_FILE, 'utf8').trim()
  } catch {
    io.err(`frame: no token file at ${tokenArg ?? DEFAULT_TOKEN_FILE}; every route but /probe answers 401 and every POST /autostart answers 403\n`)
  }
  // #2113: the hub URL and token come from the flags, else the environment, else the env file beside the config. The token is never printed.
  const resolved = resolveFrameHub({ hubArg, hubTokenFile: hubTokenArg, envFile: io.envFile ?? join(DEFAULT_CONFIG_DIR, 'env') })
  if (!resolved.ok) {
    io.err(`frame: ${resolved.message}\n${USAGE}`)
    return 2
  }
  const hubUrl = resolved.hub.url
  const hubToken = resolved.hub.token
  const localLabel = osHostname().split('.')[0] ?? osHostname()
  const server = await startFrameServer({ port, hostname: '0.0.0.0', hub: { url: hubUrl, token: hubToken }, assetsDir: assetsArg ?? DEFAULT_ASSETS_DIR, localLabel, paceTarget, token, keepDir: DEFAULT_KEEP_DIR })
  io.out(`frame on http://0.0.0.0:${server.port}/ (GET and HEAD, plus POST /autostart; every route but /probe needs the kiosk token), polling the hub at ${hubUrl} every ${FRAME_POLL_MS / 1000} s; open http://<this machine's LAN address>:${server.port}/?k=<the kiosk token>\n`)
  await new Promise<void>(() => {})
  return 0
}

/** The page `GET /` answers without the kiosk credential. It names the fix and never the token, since anyone on the LAN can read it. */
const TOKEN_MISSING_HTML =
  '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Kiosk token missing</title>' +
  '<body style="margin:0;padding:48px;background:#0b1f4d;color:#e8eefc;font:28px/1.4 system-ui,sans-serif">' +
  '<h1 style="margin:0 0 16px">Kiosk token missing</h1>' +
  '<p>This screen has no kiosk cookie. Type the first 5 characters of the token below once (or open <code>/?k=&lt;token&gt;</code>); <code>launchd/install-frame.sh</code> prints the full URL.</p>' +
  '<form method="get" action="/" style="margin-top:24px">' +
  '<input name="k" type="text" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="first 5 characters" maxlength="5" ' +
  'style="box-sizing:border-box;width:100%;padding:16px;font:28px/1.2 ui-monospace,monospace;color:#0b1f4d;background:#e8eefc;border:0;border-radius:8px">' +
  '<button type="submit" style="margin-top:16px;padding:16px 32px;font:28px/1.2 system-ui,sans-serif;color:#0b1f4d;background:#8fb4ff;border:0;border-radius:8px">Open frame</button></form></body>'
