// @vitest-environment jsdom
// The real PageApi (main.tsx's fetch adapter): rows, actions and the seen record go to the hub (#2113, #2233); the other reads stay on the bridge.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../src/page/api.js'
import { makeHealth, makeRow } from '../helpers/page-row.js'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const row = makeRow({ n: 1 })
const HUB_URL = 'https://hub.example.test:8975'
/** #2233: a row verb is `POST <hub>/api/rows/<encoded id>:<verb>`. */
const verbUrl = (verb: string): string => `${HUB_URL}/api/rows/story%3Ao%2Fr%231:${verb}`
const ACTIONS = verbUrl('start')

// The page client reads the hub config from the shell on first use.
beforeAll(() => {
  document.head.innerHTML = `<script type="application/json" id="picker-hub-config">${JSON.stringify({ url: HUB_URL, token: 'hub-token' })}</script>`
})

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  fetchMock = vi.fn(async () => jsonResponse({ row, result: null }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

function firstCall(): { path: string; method: string | undefined; contentType: string | undefined; authorization: string | undefined; body: unknown } {
  const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit]
  return {
    path,
    method: init.method,
    contentType: new Headers(init.headers).get('content-type') ?? undefined,
    authorization: new Headers(init.headers).get('authorization') ?? undefined,
    body: init.body === undefined ? undefined : JSON.parse(init.body as string),
  }
}

/** The row a launch verb answers once its thread runs: busy on a thread. */
const busyRow = (threadId: string): unknown => ({ ...row, state: { kind: 'busy', work: { kind: 'running', thread: { threadId } } } })

describe('act', () => {
  it('POSTs the args as JSON to the hub verb of the encoded subject key, with the hub token', async () => {
    await api.act('story:o/r#1', 'snooze', { until: '2026-10-12T09:00:00-04:00' })
    expect(firstCall()).toEqual({ path: verbUrl('snooze'), method: 'POST', contentType: 'application/json', authorization: 'Bearer hub-token', body: { until: '2026-10-12T09:00:00-04:00' } })
  })

  it('sends an empty object for an op with no args, and no op or requestId field for a non-launch verb', async () => {
    await api.act('story:o/r#1', 'open')
    expect(firstCall()).toMatchObject({ path: verbUrl('open'), body: {} })
  })

  it('carries the launch overrides and a requestId in a launch verb body', async () => {
    await api.act('story:o/r#1', 'start', { modelSelection: { instanceId: 'fable', model: 'fable-5.1' }, runtimeMode: 'full-access' })
    expect(firstCall()).toMatchObject({
      path: verbUrl('start'),
      body: { modelSelection: { instanceId: 'fable', model: 'fable-5.1' }, runtimeMode: 'full-access', requestId: expect.any(String) },
    })
  })

  // The op-to-verb map of reqts/hub-row-actions.md: every op the page posts is the verb of the same name on rows/{id}, with the body the verb's schema names.
  it.each([
    ['reply', { text: 'hi' }, { text: 'hi' }],
    ['resume', {}, {}],
    ['stop', {}, {}],
    ['settle', {}, {}],
    ['restore', {}, {}],
    ['retire', {}, {}],
    ['unsnooze', {}, {}],
    ['dismiss', {}, {}],
    ['cancel', {}, {}],
    ['move-to-top', {}, {}],
    ['bind', { threadId: 't-9' }, { threadId: 't-9' }],
    ['snooze', { until: null }, { until: null }],
    ['close', { as: 'dropped' }, { as: 'dropped' }],
    ['release', {}, {}],
    ['undefer', {}, {}],
    ['reopen', {}, {}],
    ['activate', {}, {}],
    ['accept-item', { itemText: 'item' }, { itemText: 'item' }],
    ['file-follow-up', { itemText: 'item', text: 'body' }, { itemText: 'item', text: 'body' }],
    ['merge', { headSha: 'abc' }, { headSha: 'abc' }],
    ['merge-now', { headSha: 'abc' }, { headSha: 'abc' }],
    ['mark-reviewed', {}, {}],
    ['close-pr', {}, {}],
  ] as const)('posts %s to its hub verb with %j', async (op, args, body) => {
    await api.act('story:o/r#1', op, args)
    expect(firstCall()).toMatchObject({ path: verbUrl(op), method: 'POST', body })
  })

  it.each(['start', 'start-new', 'start-now', 'retry', 'answer', 'review', 'define', 'repro', 'verify', 'unblock', 'fix', 'thread-on-this', 'approve'] as const)(
    'posts the launch op %s to its hub verb with one requestId and its environmentId',
    async (op) => {
      await api.act('story:o/r#1', op, { environmentId: 'env-2' })
      expect(firstCall()).toMatchObject({ path: verbUrl(op), body: { environmentId: 'env-2', requestId: expect.any(String) } })
    },
  )

  it('posts answer-with-text with its text, an environmentId and a requestId', async () => {
    await api.act('story:o/r#1', 'answer-with-text', { text: 'yes', environmentId: 'local' })
    expect(firstCall()).toMatchObject({ path: verbUrl('answer-with-text'), body: { text: 'yes', environmentId: 'local', requestId: expect.any(String) } })
  })

  it('answers a 200 with the row the hub returns as the result', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(row, 200))
    expect(await api.act('story:o/r#1', 'file-follow-up', { itemText: 'a', text: 'b' })).toEqual({ ok: true, status: 200, result: row })
  })

  it('answers a launch verb whose row is on a thread with that thread, so the page shows its Started notice', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(busyRow('t-7')))
    expect(await api.act('story:o/r#1', 'start')).toEqual({ ok: true, status: 200, result: { threadId: 't-7' } })
  })

  it('answers a Start whose row reads "Queued (N running)" as queued, with the count the label gives', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ...row, presentation: { ...row.presentation, label: 'Queued (3 running)' } }))
    expect(await api.act('story:o/r#1', 'start')).toEqual({ ok: true, status: 200, result: { queued: true, running: 3 } })
  })

  it('answers a launch whose row is neither on a thread nor queued with the row, so no notice claims a queue or a thread', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(row))
    expect(await api.act('story:o/r#1', 'start')).toEqual({ ok: true, status: 200, result: row })
  })

  it('answers a 409 with the hub message', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ name: 'Conflict', message: 'merge is held', code: 409, className: 'conflict' }, 409))
    expect(await api.act('story:o/r#1', 'merge')).toEqual({ ok: false, status: 409, message: 'merge is held' })
  })

  it('answers a 403 (the hub runs without --allow-commands) with the hub message', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ name: 'Forbidden', message: 'commands are off on this hub', code: 403, className: 'forbidden' }, 403))
    expect(await api.act('story:o/r#1', 'snooze')).toEqual({ ok: false, status: 403, message: 'commands are off on this hub' })
  })

  it('answers a 503 with the hub message', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ name: 'Unavailable', message: 'This hub has no launch wiring', code: 503, className: 'unavailable' }, 503))
    expect(await api.act('story:o/r#1', 'start')).toEqual({ ok: false, status: 503, message: 'This hub has no launch wiring' })
  })

  it('answers a request that threw as unanswered, with status 0', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'))
    expect(await api.act('story:o/r#1', 'merge')).toMatchObject({ ok: false, status: 0, unanswered: true })
  })

  it('sends the same request again after the Retry-After seconds of a 503 and answers the second response', async () => {
    vi.useFakeTimers()
    try {
      fetchMock.mockResolvedValueOnce(new Response('the bridge is restarting', { status: 503, headers: { 'retry-after': '5' } }))
      fetchMock.mockResolvedValueOnce(jsonResponse(busyRow('t-1'), 200))
      const pending = api.act('story:o/r#1', 'start', { runtimeMode: 'full-access' })
      await vi.advanceTimersByTimeAsync(4999)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(await pending).toEqual({ ok: true, status: 200, result: { threadId: 't-1' } })
      expect(fetchMock).toHaveBeenCalledTimes(2)
      const [path0, init0] = fetchMock.mock.calls[0] as [string, RequestInit]
      const [path1, init1] = fetchMock.mock.calls[1] as [string, RequestInit]
      expect([path1, init1]).toEqual([path0, init0])
    } finally {
      vi.useRealTimers()
    }
  })

  it('resends the press through a restart and shows a message naming it once 90 s of 503s pass', async () => {
    vi.useFakeTimers()
    try {
      fetchMock.mockResolvedValue(new Response('the bridge is restarting', { status: 503, headers: { 'retry-after': '5' } }))
      const pending = api.act('story:o/r#1', 'start')
      await vi.advanceTimersByTimeAsync(90_000)
      expect(await pending).toEqual({ ok: false, status: 503, message: `POST ${ACTIONS} failed: 503 (the hub is restarting; retry in a minute)` })
      expect(fetchMock).toHaveBeenCalledTimes(19)
      const bodies = new Set(fetchMock.mock.calls.map((c: unknown[]) => (c[1] as RequestInit).body))
      expect(bodies.size).toBe(1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(fetchMock).toHaveBeenCalledTimes(19)
    } finally {
      vi.useRealTimers()
    }
  })

  it('answers a failure (400, 503) with its message, and names the status when the body has no text', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ name: 'BadRequest', message: 'text: required', code: 400 }, 400))
    expect(await api.act('story:o/r#1', 'reply')).toEqual({ ok: false, status: 400, message: 'text: required' })
    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 503 }))
    expect(await api.act('story:o/r#1', 'reply')).toEqual({ ok: false, status: 503, message: `POST ${verbUrl('reply')} failed: 503` })
  })
})

describe('reads', () => {
  // #547
  it('a bridge read sends the GET again after the Retry-After seconds of a 503 and answers the second response', async () => {
    vi.useFakeTimers()
    try {
      const payload = { 'picker.groupBy': 'epic' }
      fetchMock.mockResolvedValueOnce(new Response('the bridge is restarting', { status: 503, headers: { 'retry-after': '3' } }))
      fetchMock.mockResolvedValueOnce(jsonResponse(payload))
      const pending = api.loadPrefs()
      await vi.advanceTimersByTimeAsync(2999)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      await expect(pending).resolves.toEqual(payload)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(fetchMock.mock.calls[1]).toEqual(fetchMock.mock.calls[0])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a bridge read throws a failure message naming the restart once 90 s of 503s pass, and sends nothing after', async () => {
    vi.useFakeTimers()
    try {
      fetchMock.mockResolvedValue(new Response('the bridge is restarting', { status: 503, headers: { 'retry-after': '3' } }))
      const pending = api.loadPrefs()
      const settled = expect(pending).rejects.toThrow(`GET ${HUB_URL}/api/me/prefs failed: 503 (the hub is restarting; retry in a minute)`)
      await vi.advanceTimersByTimeAsync(90_000)
      await settled
      await vi.advanceTimersByTimeAsync(60_000)
      expect(fetchMock).toHaveBeenCalledTimes(31)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a 503 with no Retry-After throws at once with one request', async () => {
    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 503 }))
    await expect(api.loadPrefs()).rejects.toThrow(`GET ${HUB_URL}/api/me/prefs failed: 503`)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('loadRows() reads the hub the page shell names, with the token in the bearer header', async () => {
    const payload = { rows: [row], health: makeHealth() }
    fetchMock.mockImplementation(async (url: string) => jsonResponse(String(url).includes('/api/system/health') ? payload.health : { total: 1, limit: 5000, skip: 0, data: payload.rows }))
    await expect(api.loadRows()).resolves.toEqual(payload)
    const urls = fetchMock.mock.calls.map(([u]) => new URL(String(u)).origin + new URL(String(u)).pathname).sort()
    expect(urls).toEqual([`${HUB_URL}/api/rows`, `${HUB_URL}/api/system/health`])
    for (const [, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) expect(new Headers(init.headers).get('authorization')).toBe('Bearer hub-token')
  })

  it('refresh() POSTs the hub /api/system:refresh with the hub token (docketship#2362)', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 202 }))
    await api.refresh()
    expect(firstCall()).toMatchObject({ path: `${HUB_URL}/api/system:refresh`, authorization: 'Bearer hub-token' })
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[1].method).toBe('POST')
  })

  it('loadProviders() GETs the hub /api/limits/providers for the project, with the hub token', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ providers: [], runtimeModes: [], defaults: {} }))
    await api.loadProviders('/work/a b')
    expect(firstCall()).toMatchObject({ path: `${HUB_URL}/api/limits/providers?project=%2Fwork%2Fa%20b`, authorization: 'Bearer hub-token' })
  })

  it('loadUpdaterProblem() GETs the hub /api/system/updater and answers its problem', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ problem: 'behind develop' }))
    await expect(api.loadUpdaterProblem?.()).resolves.toBe('behind develop')
    expect(firstCall()).toMatchObject({ path: `${HUB_URL}/api/system/updater`, authorization: 'Bearer hub-token' })
  })

  // #395
  // #2361: with a hub in the shell, the sync goes to the hub, which asks the agent on the machine. The bridge route is covered in tests/unit/hub-machine.test.ts.
  it('syncTheme() POSTs the hub\'s machine:sync-theme and resolves with the thread it started', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ threadId: 'thr-theme' }, 200))
    await expect(api.syncTheme()).resolves.toEqual({ threadId: 'thr-theme' })
    const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(path).toBe(`${HUB_URL}/api/machine:sync-theme`)
    expect(init.method).toBe('POST')
  })

  it('syncTheme() rejects with the bridge\'s error text on a 502', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'no T3 project to run the theme setup thread in' }, 502))
    await expect(api.syncTheme()).rejects.toThrow('no T3 project to run the theme setup thread in')
  })

  // #406
  it('themeReportedAt() GETs the hub\'s machine/theme-setup and resolves with the saved report time', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ reportedAt: '2026-10-09T20:04:27.393Z' }))
    await expect(api.themeReportedAt()).resolves.toBe('2026-10-09T20:04:27.393Z')
    const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(path).toBe(`${HUB_URL}/api/machine/theme-setup`)
    expect(init.method).toBe('GET')
  })

  it('loadPrefs() GETs the hub /api/me/prefs and savePref() POSTs a {key, value} body to it', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ 'picker.groupBy': 'epic' }))
    await expect(api.loadPrefs()).resolves.toEqual({ 'picker.groupBy': 'epic' })
    expect(firstCall()).toMatchObject({ path: `${HUB_URL}/api/me/prefs`, authorization: 'Bearer hub-token' })
    fetchMock.mockClear()
    fetchMock.mockResolvedValueOnce(jsonResponse({ key: 'picker.groupBy', value: 'epic' }, 201))
    await api.savePref('picker.groupBy', 'epic')
    expect(firstCall()).toEqual({ path: `${HUB_URL}/api/me/prefs`, method: 'POST', contentType: 'application/json', authorization: 'Bearer hub-token', body: { key: 'picker.groupBy', value: 'epic' } })
  })
})

describe('seen record (#896, #2233)', () => {
  // The page keeps the viewer it learned for the page load, so each test loads a fresh client.
  const freshApi = async () => {
    vi.resetModules()
    return (await import('../../src/page/api.js')).api
  }
  const record = { ack: { '/p:S1': 'ready' }, 'new-clicked': {}, 'new-cleared': {} }

  it('loadSeen() GETs the hub /api/rows/seen, which names the hub viewer, and answers the record without its login; the bridge is not asked for a viewer', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ login: 'example-owner', ...record }))
    await expect((await freshApi()).loadSeen()).resolves.toEqual(record)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(path).toBe(`${HUB_URL}/api/rows/seen`)
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer hub-token')
  })

  it('saveSeen() PATCHes the hub /api/rows/seen/<the login the hub named> with a {kind, entries} body, and asks for the login once', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ login: 'example-owner', ...record }))
    fetchMock.mockResolvedValue(jsonResponse(record))
    const page = await freshApi()
    await page.saveSeen('new-clicked', { a: '1', b: null })
    await page.saveSeen('ack', { c: '2' })
    const calls = fetchMock.mock.calls as Array<[string, RequestInit]>
    expect(calls.map(([p, i]) => `${i?.method ?? 'GET'} ${p}`)).toEqual([`GET ${HUB_URL}/api/rows/seen`, `PATCH ${HUB_URL}/api/rows/seen/example-owner`, `PATCH ${HUB_URL}/api/rows/seen/example-owner`])
    expect(new Headers(calls[1]?.[1].headers).get('authorization')).toBe('Bearer hub-token')
    expect(JSON.parse(String(calls[1]?.[1].body))).toEqual({ kind: 'new-clicked', entries: { a: '1', b: null } })
  })

  it('keeps the shared "local" record when the hub has no viewer', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ login: 'local', ...record }))
    fetchMock.mockResolvedValueOnce(jsonResponse(record))
    await (await freshApi()).saveSeen('ack', { a: '1' })
    expect((fetchMock.mock.calls[1] as [string])[0]).toBe(`${HUB_URL}/api/rows/seen/local`)
  })

  it('throws an error carrying the hub status when a save is refused, so the sender can tell a 403 from a blip', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ login: 'example-owner', ...record }))
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'The seen record is the signed-in viewer\'s alone' }, 403))
    await expect(api.saveSeen('ack', { a: '1' })).rejects.toMatchObject({ status: 403 })
  })
})

describe('connectRows build id (#2113)', () => {
  it('polls the bridge GET /api/build and forwards the id; the hub carries no build', async () => {
    fetchMock.mockImplementation(async (url: string) => (String(url) === '/api/build' ? jsonResponse({ build: 'build-7' }) : new Response('', { status: 503 })))
    const onBuild = vi.fn()
    const unsubscribe = api.connectRows(vi.fn(), onBuild, vi.fn())
    await vi.waitFor(() => expect(onBuild).toHaveBeenCalledWith('build-7'))
    unsubscribe()
  })
})

describe('transport failures', () => {
  it('explains a 502 or 504 with no JSON body as a bridge that did not answer in time', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 502 }))
    expect(await api.act('story:o/r#1', 'review')).toEqual({
      ok: false,
      status: 502,
      message: `POST ${verbUrl('review')} failed: 502 (the hub did not answer in time; it may be overloaded, retry in a minute)`,
      unanswered: true,
    })
    fetchMock.mockResolvedValueOnce(new Response('', { status: 504 }))
    await expect(api.loadPrefs()).rejects.toThrow(`GET ${HUB_URL}/api/me/prefs failed: 504 (the hub did not answer in time`)
  })

  it('keeps the error text the bridge sent on a 502 that carries one', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'T3 timed out after 30 s' }, 502))
    expect(await api.act('story:o/r#1', 'review')).toMatchObject({ ok: false, status: 502, message: 'T3 timed out after 30 s' })
  })
})

describe('a page shell with no hub (docketship#2359)', () => {
  // Without a hub address in the shell the settings reads and the pref write keep their bridge routes.
  const bridgeApi = async () => {
    document.head.innerHTML = ''
    vi.resetModules()
    const loaded = (await import('../../src/page/api.js')).api
    return loaded
  }
  afterEach(() => {
    document.head.innerHTML = `<script type="application/json" id="picker-hub-config">${JSON.stringify({ url: HUB_URL, token: 'hub-token' })}</script>`
  })

  it('reads prefs, providers and the updater problem from the bridge and writes a pref with PUT /api/me/prefs/:key', async () => {
    const bridge = await bridgeApi()
    fetchMock.mockResolvedValueOnce(jsonResponse({ 'picker.groupBy': 'epic' }))
    await expect(bridge.loadPrefs()).resolves.toEqual({ 'picker.groupBy': 'epic' })
    fetchMock.mockResolvedValueOnce(jsonResponse({ providers: [], runtimeModes: [], defaults: {} }))
    await bridge.loadProviders('/work/a')
    fetchMock.mockResolvedValueOnce(jsonResponse({ problem: null }))
    await expect(bridge.loadUpdaterProblem?.()).resolves.toBeNull()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await bridge.savePref('picker.groupBy', 'epic')
    const calls = (fetchMock.mock.calls as Array<[string, RequestInit]>).map(([path, init]) => `${init.method ?? 'GET'} ${path}`)
    expect(calls).toEqual(['GET /api/me/prefs', 'GET /api/limits/providers?project=%2Fwork%2Fa', 'GET /api/system/updater', 'PUT /api/me/prefs/picker.groupBy'])
  })
})
