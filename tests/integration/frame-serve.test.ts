// FRAME-3 (#1469): `docketship frame` serves the dashboard bundle and /frame.json to the home LAN, read-only, and polls the bridge on its own clock.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BusyWork } from '../../src/core/model.js'
import { createFrameApp, createFramePoller, FRAME_POLL_MS, frameMain, startFrameServer } from '../../src/frame/serve.js'
import { backlogSummary, healthSummary, needsCardSummary, paceSummary } from '../../src/core/home-summary.js'
import { FrameSchema } from '@docketship/contracts'
import { makeHealth, makeRow, needs } from '../helpers/page-row.js'
import { tmpDir } from '../helpers/tmp.js'

const NOW = new Date('2026-11-02T18:32:00.000Z')
// #3322: every frame route but /probe needs the kiosk credential; `kiosk` sends it as the cookie `/?k=<token>` sets.
const TOKEN = 'tok-0123456789abcdef'
const COOKIE = `docketship-frame=${TOKEN}`
const kiosk = (url: string, init: RequestInit = {}) => fetch(url, { ...init, headers: { cookie: COOKIE, ...(init.headers as Record<string, string> | undefined) } })
const MIN = 60_000

const thread = { threadId: 'dk.x.1' }
const busy = (work: BusyWork) => ({ kind: 'busy' as const, work, facts: { kind: 'ready' as const } })

/** #3322: the hub's `GET /api/env` body for the home summaries; the frame server computes `home` from it. */
const ENV_BODY = {
  owner: { login: 'jv', name: 'James' },
  machines: [
    { machine: 'alpha.local', state: 'hot', loadOne: 9, maxLoad: 8, cores: 10, loadPerCore: 0.9, cpuBusy: 0.8, freeMemoryPct: 40, slots: { total: 4, busy: 1, reserved: 1, waiting: 2 } },
    { machine: 'beta', state: 'ok', loadOne: 1, maxLoad: 8, cores: 10, loadPerCore: 0.1, cpuBusy: 0.1, freeMemoryPct: 70, slots: { total: 3, busy: 0, reserved: 0, waiting: 0 } },
  ],
  reserveSlots: 1,
  chips: [
    { id: 'merges', label: 'Merges', state: 'off', deltaPct: -30, today: 7, normal: 10, day: '2026-11-01' },
    { id: 'stories', label: 'Stories', state: 'ok', deltaPct: 0, today: 5, normal: 5, day: '2026-11-01' },
  ],
  ci: [{ repo: 'o/r', off: true, deltaMin: 3, lastWeekMin: 6, thisWeekMin: 9 }, { repo: 'o/q', off: false, deltaMin: 0, lastWeekMin: 5, thisWeekMin: 5 }],
  releases: [{ repo: 'o/r', blocker: 'develop CI is not green' }],
  workLeft: { days: 9, estimate: false, addEpicBy: '2026-11-11', epics: [{ epic: 'o/r#1', title: 'An epic', days: 9 }] },
}
/** docketship#5091: the hub's `GET /api/scorecard?days=15` body: first-try fixes, auto-merged PRs and reverts, today and a day inside the 14 before it. */
const SCORECARD_BODY = {
  rows: [
    { repo: 'o/r', day: '2026-11-02', metric: 'fix-first-try', hits: 3, total: 4, sumMs: 0 }, { repo: 'o/r', day: '2026-10-30', metric: 'fix-first-try', hits: 8, total: 10, sumMs: 0 },
    { repo: 'o/r', day: '2026-11-02', metric: 'hands-off-merge', hits: 5, total: 6, sumMs: 0 }, { repo: 'o/r', day: '2026-10-30', metric: 'hands-off-merge', hits: 20, total: 24, sumMs: 0 },
    { repo: 'o/r', day: '2026-11-02', metric: 'merge-reverted', hits: 1, total: 6, sumMs: 0 }, { repo: 'o/r', day: '2026-10-30', metric: 'merge-reverted', hits: 0, total: 24, sumMs: 0 },
  ],
}
const BUGS_BODY = { listed: [{ key: 'story:o/r#9' }, { key: 'story:o/r#10' }], hidden: 0, found: 0, fixed: 0 }
/** Needs-you rows besides the asking row of `bridgeBodies()`: an answer, an approve, a review and a verify, in rising update order. */
const NEEDS_TITLES = ['Pick the cache TTL', 'Approve the schema', 'Review the relay', 'Close the old epic']

/** #3326: the hub's `GET /api/runway?series=24h` body with more points per account than the frame may carry (the hub holds at most 288; the frame caps again). */
function runwayBody(points: number) {
  const series = (used: number): Array<[number, number]> => Array.from({ length: points }, (_, i) => [NOW.getTime() - (points - i) * 60_000, used + (i % 7)])
  return {
    accounts: [
      { key: 'acct-a', label: 'Account A', kind: 'claude-subscription', sources: [], usdLeft: null, windows: [], projection: null },
      { key: 'acct-b', label: 'Account B', kind: 'claude-subscription', sources: [], usdLeft: null, windows: [], projection: null },
      { key: 'or-1', label: 'OpenRouter', kind: 'openrouter', sources: [], usdLeft: 4, windows: [], projection: null },
    ],
    signInProblems: [],
    reserve: { windowDays: 14, dataDays: 0, measured: false, accounts: [] },
    pool: { launches: { kind: 'steady' }, inputs: { slope7dPctPerH: null, slope5hPctPerH: null, windowMinutes: 120, accountsWithoutBurn: [] } },
    openrouter: null,
    series: { 'acct-a': series(10), 'acct-b': series(40) },
  }
}

/** The bodies a bridge answers on 127.0.0.1:8974, with a title and a question that must never reach the LAN. */
function bridgeBodies() {
  const rows = [
    ...NEEDS_TITLES.map((title, i) => makeRow({ n: 10 + i, kind: 'story', state: needs(i === 1 ? 'approve' : i === 2 ? 'review' : i === 3 ? 'verify' : 'answer'), over: { title, ...(i === 0 ? { threadUrl: 'https://t3.example/alpha/dk.x.10' } : {}), updatedAt: `2026-11-0${i + 1}T00:00:00.000Z` } })),
    makeRow({ n: 1, kind: 'pr', state: busy({ kind: 'working', thread, lastActivityAt: new Date(NOW.getTime() - 4 * MIN).toISOString() }), over: { threadMachine: 'This machine', title: 'SECRET-TITLE' } }),
    makeRow({ n: 2, kind: 'pr', state: busy({ kind: 'asking', thread, question: 'Which SECRET-QUESTION should the thread use?' }), over: { threadMachine: 'Beta', title: 'Asked in the thread' } }),
  ]
  return {
    // #2113: the hub's rows page and health. These tests give the poller the same base URL for the bridge and the hub, so one fake answers both.
    '/api/rows': { total: rows.length, limit: 5000, skip: 0, data: rows },
    '/api/system/health': makeHealth({ unreachable: [] }),
    '/api/frame/closes': { closes: [{ closedAt: new Date(NOW.getTime() - 20 * MIN).toISOString() }, { closedAt: new Date(NOW.getTime() - 26 * 60 * MIN).toISOString() }] },
    '/api/frame/supply': { queue: 38, closesPerHour: 5.1, runwayH: 7.5, dryAt: '2026-11-03T02:02:00.000Z', autostartFull: false, startsToday: { auto: 4, manual: 1 } },
    '/api/frame/tokens': { accounts: [{ label: 'Account 1', leftPct: 100, resetAt: null, lastSeenMin: null }, { label: 'Account 2', leftPct: 55, resetAt: '2026-11-02T19:15:00.000Z', lastSeenMin: null }], burnPctPerH: 20, tokensLastTo: 'after reset', sevenDayWarning: false },
    '/api/runway': runwayBody(300),
    '/api/limits/usage': { limits: { machine: { autostartPausedAt: '2026-11-02T13:50:00.000Z' } }, host: 'alpha' },
    '/api/env': ENV_BODY,
    // docketship#5091: the Moving block's quality line reads these rows (today is 2026-11-02 in `NOW`).
    '/api/scorecard': SCORECARD_BODY,
    '/api/repos/autostart': { repos: [{ repo: 'o/r' }] },
    '/api/bugs': BUGS_BODY,
    // docketship#3398: the open typed asks the home's Needs you card counts; the default fixture holds none.
    '/api/asks': [],
    '/api/system/activity': {
      machines: [
        { host: 'Alpha.local', points: [{ t: NOW.getTime() - 2 * MIN, running: 3 }] },
        { host: 'Beta.local', points: [{ t: NOW.getTime() - 2 * MIN, running: 1 }] },
      ],
      expected: [],
    },
  }
}

interface FakeBridge {
  url: string
  hits: string[]
  puts: unknown[]
  /** The Authorization header of each autostart write. */
  autostartAuth: Array<string | null>
  down: boolean
  /** Milliseconds every GET answer waits before it is sent; stands in for a bridge starved by machine load. */
  delayMs: number
  close(): Promise<void>
}

async function startFakeBridge(): Promise<FakeBridge> {
  const bodies = bridgeBodies()
  const fake: FakeBridge = { url: '', hits: [], puts: [], autostartAuth: [], down: false, delayMs: 0, close: async () => {} }
  const app = new Hono()
  app.all('*', async (c) => {
    const path = new URL(c.req.url).pathname
    fake.hits.push(`${c.req.method} ${path}`)
    if (fake.down) return c.json({ error: 'down' }, 502)
    if (fake.delayMs > 0 && c.req.method === 'GET') await new Promise((r) => setTimeout(r, fake.delayMs))
    if (c.req.method === 'POST' && path === '/api/limits:autostart') {
      fake.autostartAuth.push(c.req.header('authorization') ?? null)
      const body: unknown = await c.req.json()
      fake.puts.push(body)
      return c.json({ ok: true, echoed: body })
    }
    if (c.req.method === 'POST' && path.startsWith('/api/machines/') && path.endsWith(':probe')) {
      fake.autostartAuth.push(c.req.header('authorization') ?? null)
      const machineId = path.slice('/api/machines/'.length, -':probe'.length)
      return machineId === 'saturn' ? c.json({ error: 'no machine saturn' }, 404) : c.json({ machineId, reachable: true, lastSeenAgeS: 3, t3: 'ok', load: 0.4, freeMemMb: 2048 })
    }
    const body = path in bodies ? bodies[path as keyof typeof bodies] : undefined
    return body === undefined ? c.json({ error: 'not found' }, 404) : c.json(body)
  })
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) => {
      fake.url = `http://127.0.0.1:${info.port}`
      resolve(s)
    })
  })
  fake.close = () => new Promise<void>((done) => server.close(() => done()))
  return fake
}

function assetsFixture(): string {
  const dir = tmpDir('frame-assets-')
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Frame</title>')
  writeFileSync(join(dir, 'assets', 'app.js'), 'var a = 1;')
  writeFileSync(join(dir, 'assets', 'app.css'), 'body { margin: 0; }')
  writeFileSync(join(dir, 'secret.txt'), 'outside the assets directory')
  return dir
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.useRealTimers()
  while (cleanups.length > 0) await cleanups.pop()?.()
})

async function startListener(over: { pollMs?: number; token?: string } = {}) {
  const bridge = await startFakeBridge()
  const listener = await startFrameServer({ port: 0, hostname: '127.0.0.1', hub: { url: bridge.url, token: 'hub-token' }, assetsDir: assetsFixture(), localLabel: 'Alpha', pollMs: over.pollMs ?? 60_000, token: over.token ?? TOKEN })
  cleanups.push(listener.close, bridge.close)
  return { bridge, listener, base: `http://127.0.0.1:${listener.port}` }
}

describe('the frame listener', () => {
  it.each(['/', '/assets/app.js', '/assets/app.css', '/frame.json'])('answers GET and HEAD on %s with 200', async (path) => {
    const { base } = await startListener()
    const get = await kiosk(`${base}${path}`)
    expect(get.status).toBe(200)
    const body = await get.text()
    expect(body.length).toBeGreaterThan(0)
    const head = await kiosk(`${base}${path}`, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
    expect(head.headers.get('content-type')).toBe(get.headers.get('content-type'))
  })

  it.each(['PUT', 'DELETE', 'PATCH'])('answers %s on every served path with 405 and an Allow header', async (method) => {
    const { base } = await startListener()
    for (const path of ['/', '/assets/app.js', '/frame.json', '/probe', '/nope']) {
      const res = await kiosk(`${base}${path}`, { method, body: method === 'DELETE' ? undefined : '{}' })
      expect(res.status, `${method} ${path}`).toBe(405)
      expect(res.headers.get('allow')).toBe('GET, HEAD')
    }
  })

  // #3325: the frame server forwards two verbs (POST /autostart, POST /api/machines/{id}:probe); every other POST path is not one it has.
  it.each(['/rows/x:merge', '/api/rows/x:merge', '/frame.json', '/', '/nope'])('answers POST %s with 404 and the hub sees no write', async (path) => {
    const { base, bridge } = await startListener({ token: TOKEN })
    const res = await kiosk(`${base}${path}`, { method: 'POST', body: '{}' })
    expect(res.status).toBe(404)
    expect((await fetch(`${base}${path}`, { method: 'POST', body: '{}' })).status).toBe(404)
    expect(bridge.hits.filter((h) => h.startsWith('POST'))).toEqual([])
  })

  it.each(['PUT', 'DELETE'])('answers %s on /autostart with 405', async (method) => {
    const { base } = await startListener({ token: TOKEN })
    const res = await kiosk(`${base}/autostart`, { method, body: method === 'DELETE' ? undefined : '{}' })
    expect(res.status).toBe(405)
  })

  it('serves content types the frame WebView needs', async () => {
    const { base } = await startListener()
    expect((await kiosk(`${base}/`)).headers.get('content-type')).toContain('text/html')
    expect((await kiosk(`${base}/assets/app.js`)).headers.get('content-type')).toContain('javascript')
    expect((await kiosk(`${base}/assets/app.css`)).headers.get('content-type')).toContain('text/css')
    expect((await kiosk(`${base}/frame.json`)).headers.get('content-type')).toContain('application/json')
  })

  it('returns 404 for a missing asset and for a path that climbs out of the assets directory', async () => {
    const { base } = await startListener()
    expect((await kiosk(`${base}/assets/missing.js`)).status).toBe(404)
    expect((await kiosk(`${base}/assets/..%2fsecret.txt`)).status).toBe(404)
    expect((await kiosk(`${base}/assets/%2e%2e/secret.txt`)).status).toBe(404)
    expect((await kiosk(`${base}/secret.txt`)).status).toBe(404)
  })

  it('mounts the probe page at /probe', async () => {
    const { base } = await startListener()
    const res = await kiosk(`${base}/probe`)
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('Frame probe')
  })

  it('serves a frame that names both environments and carries no thread question and no title outside home.needs.top', async () => {
    const { base } = await startListener()
    const res = await kiosk(`${base}/frame.json`)
    const text = await res.text()
    const frame = JSON.parse(text) as { environments: Array<{ id: string }>; home: { needs: { top: Array<{ title: string }> } } }
    expect(frame.environments.map((e) => e.id)).toEqual(['alpha', 'beta'])
    expect(text).not.toContain('SECRET-TITLE')
    const { top } = frame.home.needs
    expect(top).toHaveLength(3)
    const withoutTop = JSON.stringify({ ...frame, home: { ...frame.home, needs: { ...frame.home.needs, top: [] } } })
    for (const { title } of top) expect(withoutTop).not.toContain(title)
    // #3325: Review shows a needs-you row's question, so it travels in `home.needs.top[].question`, behind the kiosk credential, and nowhere else.
    expect(text).toContain('Which SECRET-QUESTION should the thread use?')
    expect(withoutTop).not.toContain('Which SECRET-QUESTION should the thread use?')
  })
})

describe('the poll against the bridge', () => {
  it('polls /api/rows and /api/system/activity once at start and a client request never triggers a bridge call', async () => {
    const { base, bridge } = await startListener()
    expect((await kiosk(`${base}/frame.json`)).status).toBe(200)
    const afterStart = [...bridge.hits]
    expect(afterStart.sort()).toEqual(['GET /api/asks', 'GET /api/bugs', 'GET /api/env', 'GET /api/frame/closes', 'GET /api/frame/supply', 'GET /api/frame/tokens', 'GET /api/limits/usage', 'GET /api/limits/usage', 'GET /api/repos/autostart', 'GET /api/rows', 'GET /api/runway', 'GET /api/scorecard', 'GET /api/system/activity', 'GET /api/system/health'])
    for (let i = 0; i < 10; i += 1) {
      await kiosk(`${base}/frame.json`)
      await kiosk(`${base}/frame.json`, { method: 'HEAD' })
      await kiosk(`${base}/`)
    }
    expect(bridge.hits).toHaveLength(afterStart.length)
  })

  it('polls every 15 s', async () => {
    expect(FRAME_POLL_MS).toBe(15_000)
    vi.useFakeTimers()
    const calls: string[] = []
    const bodies = bridgeBodies()
    const poller = createFramePoller({
      hub: { url: 'http://127.0.0.1:8974', token: 'hub-token' },
      localLabel: 'Alpha',
      pollMs: FRAME_POLL_MS,
      now: () => NOW,
      fetchJson: async (url) => {
        const path = new URL(url).pathname
        calls.push(path)
        return bodies[path as keyof typeof bodies]
      },
    })
    poller.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.sort()).toEqual(['/api/asks', '/api/bugs', '/api/env', '/api/frame/closes', '/api/frame/supply', '/api/frame/tokens', '/api/limits/usage', '/api/limits/usage', '/api/repos/autostart', '/api/rows', '/api/runway', '/api/scorecard', '/api/system/activity', '/api/system/health'])
    await vi.advanceTimersByTimeAsync(14_000)
    expect(calls).toHaveLength(14)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls).toHaveLength(28)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(calls).toHaveLength(42)
    poller.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls).toHaveLength(42)
  })

  it('answers 503 before the first poll succeeds, then keeps the last frame while the bridge is down', async () => {
    const bridge = await startFakeBridge()
    bridge.down = true
    // #2086: a clock the test moves, so the two fetches never depend on the wall clock's minute boundary.
    let clockMs = NOW.getTime()
    const listener = await startFrameServer({ port: 0, hostname: '127.0.0.1', hub: { url: bridge.url, token: 'hub-token' }, assetsDir: assetsFixture(), localLabel: 'Alpha', pollMs: 50, now: () => new Date(clockMs), token: TOKEN })
    cleanups.push(listener.close, bridge.close)
    const base = `http://127.0.0.1:${listener.port}`
    expect((await kiosk(`${base}/frame.json`)).status).toBe(503)
    bridge.down = false
    await vi.waitFor(async () => expect((await kiosk(`${base}/frame.json`)).status).toBe(200), { timeout: 3_000 })
    const before = await (await kiosk(`${base}/frame.json`)).text()
    expect((JSON.parse(before) as { asOf: string }).asOf).toBe(NOW.toISOString())
    bridge.down = true
    const hitsBefore = bridge.hits.length
    await vi.waitFor(() => expect(bridge.hits.length).toBeGreaterThan(hitsBefore + 2), { timeout: 3_000 })
    clockMs += MIN
    const during = await kiosk(`${base}/frame.json`)
    expect(during.status).toBe(200)
    expect((JSON.parse(await during.text()) as { environments: unknown[] }).environments).toEqual((JSON.parse(before) as { environments: unknown[] }).environments)
  })

  it('merges the tokens body into supply, and a failed GET /api/frame/tokens (503) leaves accounts null with the other supply fields intact', async () => {
    const poller = createFramePoller({ hub: { url: 'http://b', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW, fetchJson: async (url) => bridgeBodies()[new URL(url).pathname as keyof ReturnType<typeof bridgeBodies>] })
    await poller.pollOnce()
    expect(poller.latest()?.supply).toMatchObject({ queue: 38, burnPctPerH: 20, tokensLastTo: 'after reset', sevenDayWarning: false, accounts: [{ label: 'Account 1' }, { label: 'Account 2' }] })
    const failing = createFramePoller({
      hub: { url: 'http://b', token: 'hub-token' },
      localLabel: 'Alpha',
      pollMs: FRAME_POLL_MS,
      now: () => NOW,
      fetchJson: async (url) => {
        const path = new URL(url).pathname
        if (path === '/api/frame/tokens') throw new Error('http://b/api/frame/tokens answered 503')
        return bridgeBodies()[path as keyof ReturnType<typeof bridgeBodies>]
      },
    })
    await failing.pollOnce()
    expect(failing.latest()?.supply).toMatchObject({ queue: 38, accounts: null, burnPctPerH: null, tokensLastTo: null, sevenDayWarning: false })
  })

  it('serves the supply block, and a failed GET /api/frame/supply leaves supply null', async () => {
    const poller = createFramePoller({ hub: { url: 'http://b', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW, fetchJson: async (url) => bridgeBodies()[new URL(url).pathname as keyof ReturnType<typeof bridgeBodies>] })
    await poller.pollOnce()
    expect(poller.latest()?.supply?.runwayH).toBe(7.5)
    const failing = createFramePoller({
      hub: { url: 'http://b', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW,
      fetchJson: async (url) => {
        const path = new URL(url).pathname
        if (path === '/api/frame/supply') throw new Error('http://b/api/frame/supply answered 500')
        return bridgeBodies()[path as keyof ReturnType<typeof bridgeBodies>]
      },
    })
    await failing.pollOnce()
    expect(failing.latest()).not.toBeNull()
    expect(failing.latest()?.supply).toBeNull()
  })

  it('serves the autostart pause from /api/limits/usage, and a failed GET leaves autostart null with the rest of the frame', async () => {
    const poller = createFramePoller({ hub: { url: 'http://b', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW, fetchJson: async (url) => bridgeBodies()[new URL(url).pathname as keyof ReturnType<typeof bridgeBodies>] })
    await poller.pollOnce()
    expect(poller.latest()?.autostart).toMatchObject({ localEnvId: 'alpha', machineSince: '2026-11-02T13:50:00.000Z', totalSince: null })
    const failing = createFramePoller({
      hub: { url: 'http://b', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW,
      fetchJson: async (url) => {
        const path = new URL(url).pathname
        if (path === '/api/limits/usage') throw new Error('http://b/api/limits/usage answered 500')
        return bridgeBodies()[path as keyof ReturnType<typeof bridgeBodies>]
      },
    })
    await failing.pollOnce()
    expect(failing.latest()).not.toBeNull()
    expect(failing.latest()?.autostart).toBeNull()
  })

  // docketship#3517: the poller asks the hub for each other machine's usage by name and files the pause under that machine's environment id.
  it('reads each other machine\'s autostart pause from /api/limits/usage?machine=, and a failed read leaves that machine out', async () => {
    const seen: string[] = []
    const betaPaused = '2026-11-02T14:10:00.000Z'
    const poll = async (failBeta: boolean) => {
      const poller = createFramePoller({
        hub: { url: 'http://b', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW,
        fetchJson: async (url) => {
          const u = new URL(url)
          if (u.pathname === '/api/limits/usage' && u.searchParams.has('machine')) {
            seen.push(u.searchParams.get('machine') as string)
            if (failBeta) throw new Error('answered 400')
            return { limits: { machine: { autostartPausedAt: betaPaused } }, host: 'beta' }
          }
          return bridgeBodies()[u.pathname as keyof ReturnType<typeof bridgeBodies>]
        },
      })
      await poller.pollOnce()
      return poller.latest()
    }
    expect((await poll(false))?.autostart?.machines).toEqual({ alpha: '2026-11-02T13:50:00.000Z', beta: betaPaused })
    expect(seen).toEqual(['beta'])
    expect((await poll(true))?.autostart?.machines).toEqual({ alpha: '2026-11-02T13:50:00.000Z' })
  })

  it('builds the first frame from a bridge that answers after 7 s, as a bridge starved by machine load does', async () => {
    const bridge = await startFakeBridge()
    bridge.delayMs = 7_000
    const listener = await startFrameServer({ port: 0, hostname: '127.0.0.1', hub: { url: bridge.url, token: 'hub-token' }, assetsDir: assetsFixture(), localLabel: 'Alpha', pollMs: 60_000, token: TOKEN })
    cleanups.push(listener.close, bridge.close)
    expect((await kiosk(`http://127.0.0.1:${listener.port}/frame.json`)).status).toBe(200)
  }, 30_000)

  it('treats a malformed bridge body as a failed poll', async () => {
    const poller = createFramePoller({ hub: { url: 'http://127.0.0.1:8974', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, fetchJson: async () => ({ unexpected: true }) })
    await poller.pollOnce()
    expect(poller.latest()).toBeNull()
  })
})

describe('the pace in the frame', () => {
  it('builds pace from /api/frame/closes with the --pace-target value, and leaves titles out', async () => {
    const bodies = bridgeBodies()
    const poller = createFramePoller({ hub: { url: 'http://127.0.0.1:8974', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW, paceTarget: 30, tzOffsetMin: 0, fetchJson: async (url) => bodies[new URL(url).pathname as keyof typeof bodies] })
    await poller.pollOnce()
    expect(poller.latest()?.pace).toMatchObject({ closedToday: 1, target: 30 })
  })

  it('serves pace null and still the rest of the frame when /api/frame/closes fails', async () => {
    const bodies = bridgeBodies()
    const poller = createFramePoller({
      hub: { url: 'http://127.0.0.1:8974', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW,
      fetchJson: async (url) => {
        const path = new URL(url).pathname
        if (path === '/api/frame/closes') throw new Error('down')
        return bodies[path as keyof typeof bodies]
      },
    })
    await poller.pollOnce()
    expect(poller.latest()?.pace).toBeNull()
    expect(poller.latest()?.environments).toHaveLength(2)
  })

  it('serves pace null when the closes body is malformed', async () => {
    const bodies = bridgeBodies()
    const poller = createFramePoller({ hub: { url: 'http://127.0.0.1:8974', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW, fetchJson: async (url) => { const path = new URL(url).pathname; return path === '/api/frame/closes' ? { closes: 'x' } : bodies[path as keyof typeof bodies] } })
    await poller.pollOnce()
    expect(poller.latest()?.pace).toBeNull()
  })
})

// FRAME-13 (#1727): the listener's one write, POST /autostart, forwards a pause to the hub when the kiosk URL's token matches.
const post = (base: string, body: unknown) => fetch(`${base}/autostart`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

describe('POST /autostart', () => {
  it('forwards scope all as total and returns the bridge reply', async () => {
    const { base, bridge } = await startListener({ token: TOKEN })
    const res = await post(base, { scope: 'all', paused: true, k: TOKEN })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, echoed: { scope: 'total', paused: true } })
    expect(bridge.puts).toEqual([{ scope: 'total', paused: true }])
    expect(bridge.hits).toContain('POST /api/limits:autostart')
    expect(bridge.autostartAuth).toEqual(['Bearer hub-token'])
  })

  it('maps the bridge own environment id to machine', async () => {
    const { base, bridge } = await startListener({ token: TOKEN })
    const res = await post(base, { scope: 'alpha', paused: false, k: TOKEN })
    expect(res.status).toBe(200)
    expect(bridge.puts).toEqual([{ scope: 'machine', paused: false }])
  })

  it('forwards scope beta, a machine other than the frame\'s own, as machine beta (#3325)', async () => {
    const { base, bridge } = await startListener({ token: TOKEN })
    const res = await post(base, { scope: 'beta', paused: true, k: TOKEN })
    expect(res.status).toBe(200)
    expect(bridge.puts).toEqual([{ scope: 'machine', machine: 'beta', paused: true }])
    expect(bridge.autostartAuth).toEqual(['Bearer hub-token'])
  })

  it('returns 400 for an unknown environment id and a non-boolean paused', async () => {
    const { base, bridge } = await startListener({ token: TOKEN })
    const unknown = await post(base, { scope: 'saturn', paused: true, k: TOKEN })
    expect(unknown.status).toBe(400)
    expect(await unknown.text()).toContain('saturn')
    expect((await post(base, { scope: 'all', paused: 'yes', k: TOKEN })).status).toBe(400)
    expect(bridge.puts).toEqual([])
  })

  it.each([undefined, 'wrong-token-0123456789', 'x'])('returns 403 for token %j and the hub sees no write', async (k) => {
    const { base, bridge } = await startListener({ token: TOKEN })
    const res = await post(base, { scope: 'all', paused: true, ...(k === undefined ? {} : { k }) })
    expect(res.status).toBe(403)
    expect(bridge.hits.filter((h) => h.startsWith('POST'))).toEqual([])
  })

  it('returns 403 for every POST when no token is configured', async () => {
    const { base, bridge } = await startListener({ token: '' })
    expect((await post(base, { scope: 'all', paused: true, k: '' })).status).toBe(403)
    expect(bridge.puts).toEqual([])
  })

  it('returns 502 while the bridge is down', async () => {
    const { base, bridge } = await startListener({ token: TOKEN })
    bridge.down = true
    expect((await post(base, { scope: 'all', paused: true, k: TOKEN })).status).toBe(502)
  })

  it('never serves the token in a GET response', async () => {
    const { base } = await startListener({ token: TOKEN })
    for (const path of ['/', '/frame.json', '/probe']) expect(await (await kiosk(`${base}${path}`)).text()).not.toContain(TOKEN)
  })
})

// #3325: Check health asks the hub to probe each machine through the frame server, which forwards only that verb.
describe('POST /api/machines/{id}:probe (#3325)', () => {
  const probe = (base: string, id: string, init: RequestInit = {}) => kiosk(`${base}/api/machines/${id}:probe`, { method: 'POST', ...init })

  it('forwards to the hub with the hub token and returns its reading', async () => {
    const { base, bridge } = await startListener({ token: TOKEN })
    const res = await probe(base, 'beta')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ machineId: 'beta', reachable: true, lastSeenAgeS: 3, t3: 'ok', load: 0.4, freeMemMb: 2048 })
    expect(bridge.hits).toContain('POST /api/machines/beta:probe')
    expect(bridge.autostartAuth).toEqual(['Bearer hub-token'])
  })

  it('passes the hub\'s 404 for a machine it does not know', async () => {
    const { base } = await startListener({ token: TOKEN })
    expect((await probe(base, 'saturn')).status).toBe(404)
  })

  it('answers 401 without the kiosk credential and the hub sees no probe', async () => {
    const { base, bridge } = await startListener({ token: TOKEN })
    expect((await fetch(`${base}/api/machines/beta:probe`, { method: 'POST' })).status).toBe(401)
    expect(bridge.hits.filter((h) => h.startsWith('POST'))).toEqual([])
  })

  it.each(['revoke', 'merge'])('answers 404 for the verb %s on a machine path', async (verb) => {
    const { base, bridge } = await startListener({ token: TOKEN })
    expect((await kiosk(`${base}/api/machines/beta:${verb}`, { method: 'POST' })).status).toBe(404)
    expect(bridge.hits.filter((h) => h.startsWith('POST'))).toEqual([])
  })

  it('answers 502 while the hub is down', async () => {
    const { base, bridge } = await startListener({ token: TOKEN })
    bridge.down = true
    expect((await probe(base, 'beta')).status).toBe(502)
  })
})

describe('createFrameApp', () => {
  it('returns 404 at / when the bundle is not built', async () => {
    const app = createFrameApp({ latest: () => null, assetsDir: join(tmpDir('frame-empty-'), 'missing'), token: TOKEN })
    const res = await app.request('/', { headers: { cookie: COOKIE } })
    expect(res.status).toBe(404)
  })
})

describe('docketship frame arguments', () => {
  it('exits 2 for --token-file with no path', async () => {
    expect(await frameMain(['--token-file'], { out: () => {}, err: () => {} })).toBe(2)
  })

  it.each([['--pace-target'], ['--pace-target', 'x'], ['--pace-target', '0'], ['--pace-target', '-3'], ['--port'], ['--port', 'x'], ['--port', '70000'], ['--bogus'], ['stray']])('exits 2 with usage for %j', async (...args) => {
    const err: string[] = []
    expect(await frameMain(args.flat(), { out: () => {}, err: (text) => err.push(text) })).toBe(2)
    expect(err.join('')).toContain('usage: docketship frame')
  })
})

describe('the board in /frame.json (reqts/frame-summary-screen.md)', () => {
  type Board = { health: { summary: string; hot: boolean; machines: Array<{ name: string; hot: boolean; read: string }>; slots: { busy: number; open: number; reserved: number; waiting: number; note: string } | null; releaseLine: string | null }; headline: { busy: number; total: number; waiting: number; daysLeft: number | null; capacity: { text: string; negative: boolean } | null }; moving: { rows: Array<{ id: string; label: string; today: number | null; normal: number | null; value: string; count: string }>; quality: { fixed: string; normal: string; reverted: number; merged: number } | null }; backlog: { hero: string; addBy: string | null; hot: boolean; repos: unknown[] }; runway: { head: string; hot: boolean; rows: Array<{ name: string; kind: string; pctText: string }> } | null; needs: { summary: string; counts: Array<{ need: string; n: number }>; matrix: { ages: string[]; rows: Array<{ name: string; total: number }> } | null } }
  const boardOf = async (): Promise<Board> => {
    const { base } = await startListener()
    return ((await (await kiosk(`${base}/frame.json`)).json()) as { board: Board }).board
  }

  it('draws System health from machine slots, not threads: 7 slots over 2 machines, with the held release', async () => {
    const { health } = await boardOf()
    expect(health.machines.map((m) => [m.name, m.hot])).toEqual([['Alpha', true], ['Beta', false]])
    expect(health.slots).toEqual({ busy: 1, open: 5, reserved: 1, waiting: 2, note: '1 busy · 5 open · 1 kept for you · 2 waiting on you' })
    expect(health.summary).toBe('Alpha hot · 5 open')
    expect(health.releaseLine).toBe('Release held: o/r, develop CI is not green')
  })

  it('draws the Backlog hero from /api/env the way the picker does, and no Pace block', async () => {
    const board = await boardOf()
    expect(board.backlog).toMatchObject({ hero: '9 days', addBy: 'Nov 11', hot: false, repos: [] })
    expect('pace' in board).toBe(false)
  })

  it('carries the headline strip: slots busy of total, the needs-you count, the days left and no capacity while no account has a 7-day window (#5091)', async () => {
    const { headline } = await boardOf()
    expect(headline).toEqual({ busy: 1, total: 7, waiting: 5, daysLeft: 9, capacity: null })
  })

  it('carries the Moving rows from the pace chips of /api/env and the quality line from /api/scorecard (#5091)', async () => {
    const { moving } = await boardOf()
    expect(moving.rows.map((r) => [r.id, r.today, r.normal, r.count])).toEqual([['merges', 7, 10, '7 vs 10'], ['stories', 5, 5, '5 vs 5'], ['epics', null, null, '–']])
  })

  it('carries the quality line from /api/scorecard on the poller\'s own clock, and none when /api/scorecard fails (#5091)', async () => {
    const bodies = bridgeBodies()
    const pollWith = async (failScorecard: boolean) => {
      const poller = createFramePoller({
        hub: { url: 'http://b', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW,
        fetchJson: async (url) => {
          const path = new URL(url).pathname
          if (failScorecard && path === '/api/scorecard') throw new Error('http://b/api/scorecard answered 500')
          return bodies[path as keyof typeof bodies]
        },
      })
      await poller.pollOnce()
      return poller.latest()?.board?.moving
    }
    expect((await pollWith(false))?.quality).toMatchObject({ fixed: '75%', normal: '80%', reverted: 1, merged: 6 })
    expect((await pollWith(true))?.quality).toBeNull()
    expect((await pollWith(true))?.rows).toHaveLength(3)
  })

  it('draws the Runway rows of /api/runway: a subscription row per Claude account and a dollars row for the API key', async () => {
    const { runway } = await boardOf()
    expect(runway?.hot).toBe(false)
    expect(runway?.head).toContain('all under pace')
    expect(runway?.rows.map((r) => [r.name, r.kind])).toEqual([['Account A', 'subscription'], ['Account B', 'subscription'], ['OpenRouter', 'api']])
    expect(runway?.rows[2]?.pctText).toBe('$4')
  })

  it('draws the Needs you counts and age matrix from the needs-you rows, and leaves the owner\'s titles out', async () => {
    const { needs } = await boardOf()
    expect(needs.counts.map((c) => c.need)).toContain('answer')
    // docketship#4298: the counts line sums to the total the summary names.
    expect(needs.counts.reduce((n, c) => n + c.n, 0)).toBe(5)
    expect(needs.matrix?.ages).toEqual(['< 1 d', '1–2 d', '2–7 d', '> 7 d'])
    expect(needs.matrix?.rows.map((r) => r.name)).toEqual(['Do now', 'Quick', 'Deep', 'Hands-on', 'not yours'])
    expect(needs.summary).toBe(needsCardSummary(5, 0, 2))
    expect(JSON.stringify(needs)).not.toContain('Which SECRET-QUESTION should the thread use?')
  })

  it('leaves board null, and the rest of the frame, when /api/env fails; leaves only runway null when /api/runway fails', async () => {
    const bodies = bridgeBodies()
    const pollWith = async (failPath: string) => {
      const poller = createFramePoller({
        hub: { url: 'http://b', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW,
        fetchJson: async (url) => {
          const path = new URL(url).pathname
          if (path === failPath) throw new Error(`http://b${path} answered 500`)
          return bodies[path as keyof typeof bodies]
        },
      })
      await poller.pollOnce()
      return poller.latest()
    }
    const noEnv = await pollWith('/api/env')
    expect(noEnv?.board).toBeNull()
    expect(noEnv?.environments).toHaveLength(2)
    const noRunway = await pollWith('/api/runway')
    expect(noRunway?.board?.runway).toBeNull()
    expect(noRunway?.board?.health.machines).toHaveLength(2)
  })

  it('keeps polling and leaves runway and capacity null when /api/runway answers without its reserve (#5091)', async () => {
    const bodies = bridgeBodies()
    const { reserve: _reserve, ...noReserve } = bodies['/api/runway']
    const poller = createFramePoller({ hub: { url: 'http://b', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW, fetchJson: async (url) => (new URL(url).pathname === '/api/runway' ? noReserve : bodies[new URL(url).pathname as keyof typeof bodies]) })
    await poller.pollOnce()
    expect(poller.latest()?.board?.runway).toBeNull()
    expect(poller.latest()?.board?.headline.capacity).toBeNull()
    expect(poller.latest()?.board?.health.machines).toHaveLength(2)
  })
})

describe('the home summaries in /frame.json (#3322)', () => {
  it('carries health, pace, backlog and needs equal to the home summaries over the same inputs', async () => {
    const { base } = await startListener()
    const frame = (await (await kiosk(`${base}/frame.json`)).json()) as { home: unknown }
    const env = ENV_BODY
    expect(frame.home).toEqual({
      health: healthSummary(env.machines as Parameters<typeof healthSummary>[0]),
      pace: paceSummary(env.chips as Parameters<typeof paceSummary>[0], env.ci.filter((c) => c.off).length),
      backlog: backlogSummary({ days: env.workLeft.days, epics: env.workLeft.epics.length }),
      needs: {
        // The asking row (no `updatedAt`) sorts first among the answers; the rows' own order is `ownerQueue`'s.
        count: 5,
        summary: needsCardSummary(5, 0, 2),
        top: [
          { title: 'Asked in the thread', repo: 'o/r', question: 'Which SECRET-QUESTION should the thread use?', threadUrl: null },
          { title: 'Pick the cache TTL', repo: 'o/r', question: 'Answer what this story asks about detail-answer?', threadUrl: 'https://t3.example/alpha/dk.x.10' },
          { title: 'Approve the schema', repo: 'o/r', question: 'Approve this story so automation can build it?', threadUrl: null },
        ],
      },
    })
  })

  it('leaves home null and the rest of the frame when /api/env fails', async () => {
    const bodies = bridgeBodies()
    const poller = createFramePoller({
      hub: { url: 'http://b', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW,
      fetchJson: async (url) => {
        const path = new URL(url).pathname
        if (path === '/api/env') throw new Error('http://b/api/env answered 500')
        return bodies[path as keyof typeof bodies]
      },
    })
    await poller.pollOnce()
    expect(poller.latest()?.home).toBeNull()
    expect(poller.latest()?.environments).toHaveLength(2)
  })

  it('counts no bugs for a repo whose /api/bugs read fails, and still builds home', async () => {
    const bodies = bridgeBodies()
    const poller = createFramePoller({
      hub: { url: 'http://b', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW,
      fetchJson: async (url) => {
        const path = new URL(url).pathname
        if (path === '/api/bugs') throw new Error('down')
        return bodies[path as keyof typeof bodies]
      },
    })
    await poller.pollOnce()
    expect(poller.latest()?.home?.needs.summary).toBe(needsCardSummary(5, 0, 0))
  })

  it("counts the hub's ask cards when no row waits, as the home card does (#3398)", async () => {
    const bodies = { ...bridgeBodies(), '/api/rows': { total: 0, limit: 5000, skip: 0, data: [] }, '/api/asks': [{ threadId: 't1' }, { threadId: 't2' }, { threadId: 't3' }] }
    const poller = createFramePoller({
      hub: { url: 'http://b', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW,
      fetchJson: async (url) => bodies[new URL(url).pathname as keyof typeof bodies],
    })
    await poller.pollOnce()
    expect(poller.latest()?.home?.needs.summary).toBe(needsCardSummary(0, 3, 2))
    expect(poller.latest()?.home?.needs.summary).toBe('3 answers · 2 bugs')
  })

  it('counts no asks when /api/asks fails, and still builds home (#3398)', async () => {
    const bodies = { ...bridgeBodies(), '/api/rows': { total: 0, limit: 5000, skip: 0, data: [] } }
    const poller = createFramePoller({
      hub: { url: 'http://b', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW,
      fetchJson: async (url) => {
        const path = new URL(url).pathname
        if (path === '/api/asks') throw new Error('down')
        return bodies[path as keyof typeof bodies]
      },
    })
    await poller.pollOnce()
    expect(poller.latest()?.home?.needs.summary).toBe(needsCardSummary(0, 0, 2))
  })

  it('parses with FrameSchema from packages/contracts', async () => {
    const { base } = await startListener()
    const parsed = FrameSchema.safeParse(await (await kiosk(`${base}/frame.json`)).json())
    expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues)).toBe(true)
  })
})

describe('the kiosk credential on every frame route (#3322)', () => {
  const PATHS = ['/', '/frame.json', '/assets/app.js']

  it.each(PATHS)('answers GET %s with 401 and no body detail when there is no cookie and no k', async (path) => {
    const { base } = await startListener()
    const res = await fetch(`${base}${path}`)
    expect(res.status).toBe(401)
    expect(await res.text()).not.toContain('Frame')
  })

  it.each(PATHS)('answers %s with 401 for a wrong cookie and a wrong k', async (path) => {
    const { base } = await startListener()
    expect((await fetch(`${base}${path}`, { headers: { cookie: 'docketship-frame=wrong-token-0123456789' } })).status).toBe(401)
    expect((await fetch(`${base}${path}?k=wrong-token-0123456789`, { redirect: 'manual' })).status).toBe(401)
  })

  // A frame whose saved URL lacks the token reloads into this page, so the screen names the fix rather than showing JSON.
  it('answers GET / without the credential with a 401 HTML page that names the kiosk token and the /?k= URL', async () => {
    const { base } = await startListener()
    const res = await fetch(`${base}/`)
    expect(res.status).toBe(401)
    expect(res.headers.get('content-type')).toContain('text/html')
    const body = await res.text()
    expect(body).toContain('Kiosk token missing')
    expect(body).toContain('/?k=')
    expect(body).not.toContain(TOKEN)
  })

  // A frame with no adb path (no USB power, Wi-Fi adb off) gets its token typed on the touchscreen: the 401 page carries a GET form to `/` whose field is `k`.
  it('puts a GET form with a text field named k on the 401 page, and that form submission sets the cookie', async () => {
    const { base } = await startListener()
    const body = await (await fetch(`${base}/`)).text()
    expect(body).toMatch(/<form[^>]*method="get"[^>]*action="\/"/)
    expect(body).toMatch(/<input[^>]*name="k"/)
    expect(body).not.toContain(TOKEN)
    const submitted = await fetch(`${base}/?k=${TOKEN}`, { redirect: 'manual' })
    expect(submitted.status).toBe(302)
    expect(submitted.headers.get('location')).toBe('/')
    expect(submitted.headers.get('set-cookie')).toContain('docketship-frame=')
  })

  // Typing 48 characters on the frame's touch keyboard failed in practice, so `/` also takes the token's first 5 characters; the cookie still holds the full token.
  it('accepts the first 5 characters of the token at / as a short code that sets the full-token cookie', async () => {
    const { base } = await startListener()
    const res = await fetch(`${base}/?k=${TOKEN.slice(0, 5)}`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/')
    expect(res.headers.get('set-cookie')).toContain(`docketship-frame=${TOKEN}`)
  })

  it('rejects a 4-character prefix, a wrong 5-character code, and the short code on any route but /', async () => {
    const { base } = await startListener()
    expect((await fetch(`${base}/?k=${TOKEN.slice(0, 4)}`, { redirect: 'manual' })).status).toBe(401)
    expect((await fetch(`${base}/?k=zzzzz`, { redirect: 'manual' })).status).toBe(401)
    expect((await fetch(`${base}/frame.json?k=${TOKEN.slice(0, 5)}`, { redirect: 'manual' })).status).toBe(401)
  })

  it('answers every route with 401 when no token is configured, even for k=', async () => {
    const { base } = await startListener({ token: '' })
    expect((await fetch(`${base}/frame.json`)).status).toBe(401)
    expect((await fetch(`${base}/?k=`, { redirect: 'manual' })).status).toBe(401)
  })

  // An open page compares `bundle` across polls and reloads when it changes, so a rebuilt or restarted server reaches the wall frame.
  it.each(['app.js', 'app.css'])('changes the bundle id when a build changes only assets/%s, since index.html is the same in every build', async (file) => {
    const assetsDir = tmpDir('frame-bundle-id-')
    mkdirSync(join(assetsDir, 'assets'))
    for (const name of ['index.html', 'assets/app.js', 'assets/app.css']) writeFileSync(join(assetsDir, name), 'one')
    const app = createFrameApp({ latest: () => ({}) as never, assetsDir, token: 'kiosk-token-0123456789' })
    const bundleOf = async (): Promise<unknown> => ((await (await app.request('/frame.json', { headers: { cookie: 'docketship-frame=kiosk-token-0123456789' } })).json()) as { bundle?: unknown }).bundle
    const first = await bundleOf()
    expect(await bundleOf()).toBe(first)
    writeFileSync(join(assetsDir, 'assets', file), 'two')
    expect(await bundleOf()).not.toBe(first)
  })

  it('carries the served bundle id in /frame.json, the same on every poll until index.html changes', async () => {
    const assets = assetsFixture()
    const bridge = await startFakeBridge()
    const listener = await startFrameServer({ port: 0, hostname: '127.0.0.1', hub: { url: bridge.url, token: 'hub-token' }, assetsDir: assets, localLabel: 'Alpha', pollMs: 60_000, token: TOKEN })
    cleanups.push(listener.close, bridge.close)
    const base = `http://127.0.0.1:${listener.port}`
    const bundleOf = async (): Promise<unknown> => ((await (await kiosk(`${base}/frame.json`)).json()) as { bundle?: unknown }).bundle
    const first = await bundleOf()
    expect(typeof first).toBe('string')
    expect(await bundleOf()).toBe(first)
    writeFileSync(join(assets, 'index.html'), '<!doctype html><title>Frame</title><script src="/assets/app-2.js"></script>')
    const second = await bundleOf()
    expect(typeof second).toBe('string')
    expect(second).not.toBe(first)
  })

  it('answers GET /frame.json with 200 for the cookie', async () => {
    const { base } = await startListener()
    expect((await kiosk(`${base}/frame.json`)).status).toBe(200)
  })

  it('answers GET /?k=<token> with a redirect to / and an HttpOnly cookie that then opens every route', async () => {
    const { base } = await startListener()
    const res = await fetch(`${base}/?k=${TOKEN}`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/')
    const cookie = res.headers.get('set-cookie') ?? ''
    expect(cookie).toContain(`docketship-frame=${TOKEN}`)
    expect(cookie).toMatch(/HttpOnly/i)
    expect(cookie).toMatch(/SameSite=Strict/i)
    expect(cookie).toMatch(/Path=\//)
    const sent = cookie.split(';')[0] ?? ''
    for (const path of PATHS) expect((await fetch(`${base}${path}`, { headers: { cookie: sent } })).status, path).toBe(200)
  })

  it('answers GET /frame.json?k=<token> with 200', async () => {
    const { base } = await startListener()
    expect((await fetch(`${base}/frame.json?k=${TOKEN}`)).status).toBe(200)
  })

  it('leaves /probe open without a credential', async () => {
    const { base } = await startListener()
    expect((await fetch(`${base}/probe`)).status).toBe(200)
  })

  it('forwards POST /autostart for the cookie with no k in the body', async () => {
    const { base, bridge } = await startListener()
    const res = await fetch(`${base}/autostart`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: COOKIE }, body: JSON.stringify({ scope: 'all', paused: true }) })
    expect(res.status).toBe(200)
    expect(bridge.puts).toEqual([{ scope: 'total', paused: true }])
  })
})

describe('the runway series in /frame.json (#3326)', () => {
  it('carries each Claude account\'s 7-day headroom with at most 288 points', async () => {
    const { base } = await startListener()
    const frame = (await (await kiosk(`${base}/frame.json`)).json()) as { runway: { accounts: Array<{ label: string; series: Array<[number, number]> }> } | null }
    expect(frame.runway?.accounts.map((a) => a.label)).toEqual(['Account A', 'Account B'])
    for (const account of frame.runway?.accounts ?? []) {
      expect(account.series.length).toBeGreaterThan(0)
      expect(account.series.length).toBeLessThanOrEqual(288)
    }
    // Headroom is 100 minus the 7-day used percent of the newest point (used 10 + (299 % 7) = 15).
    expect(frame.runway?.accounts[0]?.series.at(-1)?.[1]).toBe(85)
  })

  it('asks the hub for series=24h', async () => {
    const bodies = bridgeBodies()
    const urls: string[] = []
    const poller = createFramePoller({
      hub: { url: 'http://b', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW,
      fetchJson: async (url) => {
        urls.push(url)
        return bodies[new URL(url).pathname as keyof typeof bodies]
      },
    })
    await poller.pollOnce()
    expect(urls).toContain('http://b/api/runway?series=24h')
  })

  it('leaves runway null and the rest of the frame when /api/runway fails', async () => {
    const bodies = bridgeBodies()
    const poller = createFramePoller({
      hub: { url: 'http://b', token: 'hub-token' }, localLabel: 'Alpha', pollMs: FRAME_POLL_MS, now: () => NOW,
      fetchJson: async (url) => {
        const path = new URL(url).pathname
        if (path === '/api/runway') throw new Error('http://b/api/runway answered 500')
        return bodies[path as keyof typeof bodies]
      },
    })
    await poller.pollOnce()
    expect(poller.latest()?.runway).toBeNull()
    expect(poller.latest()?.environments).toHaveLength(2)
  })
})
