// #2251: the page client (src/page/hub-reads.ts and src/page/api.ts) against a fake hub over real HTTP and socket.io. The jsdom page tests
// mount the App over a stubbed PageApi; this file covers the client those stubs stand in for: rows, health, the row log, live upserts and
// removes, reconnect after a dropped socket, first-load refusal and outage, and the action calls the page posts.
import { createServer, type Server } from 'node:http'
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { createHubReads, isHubRefusal } from '../../src/page/hub-reads.js'
import type { RowsEvent, StreamStatus } from '../../src/page/page-state.js'
import { closePageHubs, PAGE_HUB_TOKEN as TOKEN, startPageHub } from '../helpers/page-hub.js'

const stops: Array<() => void> = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})
afterAll(closePageHubs)

/** Follows the hub's stream; the arrays fill as events arrive. */
function follow(base: string, token = TOKEN, fetchImpl?: typeof fetch) {
  const events: RowsEvent[] = []
  const statuses: StreamStatus[] = []
  const reads = createHubReads({ url: base, token }, fetchImpl === undefined ? {} : { fetch: fetchImpl })
  stops.push(reads.connectRows((e) => events.push(e), undefined, (s) => statuses.push(s)))
  const snapshots = () => events.filter((e) => e.type === 'snapshot').length
  return { reads, events, statuses, snapshots }
}

describe('rows, health and the row log', () => {
  it('loads every row and the health as one payload', async () => {
    const { base } = await startPageHub()
    const payload = await createHubReads({ url: base, token: TOKEN }).loadRows()
    expect(payload.rows.map((r) => r.title).sort()).toEqual(['Another story', 'Hub serves rows'])
    expect(payload.health.t3).toEqual([{ kind: 'network' }])
    expect(typeof payload.health.asOf).toBe('string')
  })

  it('filters rows by project and leaves none for a project the hub does not know', async () => {
    const { base } = await startPageHub()
    const reads = createHubReads({ url: base, token: TOKEN })
    expect((await reads.loadRows('/nowhere')).rows).toEqual([])
  })

  it('reads a row log as text and throws the status of a refused read', async () => {
    const { base } = await startPageHub()
    expect(await createHubReads({ url: base, token: TOKEN }).fetchRowLog('story:acme/app#7')).toBe('')
    await expect(createHubReads({ url: base, token: 'wrong' }).fetchRowLog('story:acme/app#7')).rejects.toThrow('401')
  })

  it('marks a refused read so the page shows the token message', async () => {
    const { base } = await startPageHub()
    const error = await createHubReads({ url: base, token: 'wrong' }).loadRows().catch((e: unknown) => e)
    expect(isHubRefusal(error)).toBe(true)
    expect(isHubRefusal(new Error('boom'))).toBe(false)
  })
})

/** A TCP relay in front of the hub; `drop` cuts every open connection (the live socket included) and the relay keeps listening. */
async function relay(targetPort: number) {
  const open = new Set<Socket>()
  const server = createTcpServer((client) => {
    const upstream = connect(targetPort, '127.0.0.1')
    for (const s of [client, upstream]) {
      open.add(s)
      s.on('close', () => open.delete(s))
      s.on('error', () => undefined)
    }
    client.pipe(upstream)
    upstream.pipe(client)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  stops.push(() => { open.forEach((s) => s.destroy()); server.close() })
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, drop: () => open.forEach((s) => s.destroy()) }
}

describe('live updates', () => {
  it('sends a snapshot first, then an upsert for a changed row', async () => {
    const { base, setIssues } = await startPageHub()
    const { events, statuses } = follow(base)
    await expect.poll(() => events.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1)
    expect(events[0]?.type).toBe('snapshot')
    expect(statuses.at(-1)?.state).toBe('live')
    await setIssues([7, 'Renamed'], [8, 'Another story'])
    await expect.poll(() => events.some((e) => e.type === 'diff' && e.diff.upsert.some((r) => r.title === 'Renamed')), { timeout: 10_000 }).toBe(true)
  })

  it('applies an added row as an upsert', async () => {
    const { base, setIssues } = await startPageHub()
    const { events } = follow(base)
    await expect.poll(() => events.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1)
    await setIssues([7, 'Hub serves rows'], [8, 'Another story'], [9, 'Third story'])
    await expect.poll(() => events.some((e) => e.type === 'diff' && e.diff.upsert.some((r) => r.title === 'Third story')), { timeout: 10_000 }).toBe(true)
  })

  it('reaches the page as a diff, with the health, for a row that leaves the hub', async () => {
    const { base, setIssues } = await startPageHub()
    const { events } = follow(base)
    await expect.poll(() => events.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1)
    await setIssues([7, 'Hub serves rows'])
    await expect.poll(() => events.some((e) => e.type === 'diff' && e.diff.remove.includes('story:acme/app#8')), { timeout: 10_000 }).toBe(true)
    for (const event of events) if (event.type === 'diff') expect(event.diff.health).not.toBeNull()
  })

  it('reads the full state again after the socket drops, and reports reconnecting then live', async () => {
    const hub = await startPageHub()
    const { base, drop } = await relay(hub.port)
    const { snapshots, statuses } = follow(base)
    await expect.poll(snapshots, { timeout: 10_000 }).toBe(1)
    const before = statuses.length
    drop()
    await expect.poll(() => statuses.slice(before).some((s) => s.state === 'reconnecting'), { timeout: 10_000 }).toBe(true)
    await expect.poll(snapshots, { timeout: 10_000 }).toBe(2)
    await expect.poll(() => statuses.at(-1)?.state, { timeout: 10_000 }).toBe('live')
  }, 15_000)
})

describe('first load that fails', () => {
  it('reports refused and delivers no event for a wrong token', async () => {
    const { base } = await startPageHub()
    const { events, statuses } = follow(base, 'wrong')
    await expect.poll(() => statuses.at(-1)?.state, { timeout: 10_000 }).toBe('refused')
    expect(events).toEqual([])
  })

  it('reports refused when the snapshot read answers 403 after the socket connected', async () => {
    const { base } = await startPageHub()
    const refusing: typeof fetch = async () => new Response('no', { status: 403 })
    const { events, statuses } = follow(base, TOKEN, refusing)
    await expect.poll(() => statuses.at(-1)?.state, { timeout: 10_000 }).toBe('refused')
    expect(events).toEqual([])
  })

  it('reports reconnecting while the hub is down, and delivers a snapshot once it answers', async () => {
    const { base } = await startPageHub()
    let calls = 0
    const flaky: typeof fetch = (input, init) => (++calls <= 2 ? Promise.resolve(new Response('down', { status: 503 })) : fetch(input, init))
    const { events, statuses } = follow(base, TOKEN, flaky)
    await expect.poll(() => statuses.some((s) => s.state === 'reconnecting'), { timeout: 10_000 }).toBe(true)
    expect(events).toEqual([])
    await expect.poll(() => events.some((e) => e.type === 'snapshot'), { timeout: 12_000 }).toBe(true)
    expect(statuses.at(-1)?.state).toBe('live')
  }, 20_000)

  it('keeps reporting reconnecting when nothing listens at the hub address', async () => {
    const unused = createTcpServer()
    await new Promise<void>((resolve) => unused.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(unused.address() as AddressInfo).port}`
    await new Promise<void>((resolve) => unused.close(() => resolve()))
    const { events, statuses } = follow(base)
    await expect.poll(() => statuses.at(-1)?.state, { timeout: 10_000 }).toBe('reconnecting')
    expect(events).toEqual([])
  })
})

/** A fake bridge: answers the page's row verb with a scripted reply and records what the page sent. */
async function fakeBridge(reply: (n: number, res: import('node:http').ServerResponse) => void) {
  const requests: Array<{ method: string; url: string; body: unknown }> = []
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString()
      requests.push({ method: req.method ?? '', url: req.url ?? '', body: text === '' ? null : JSON.parse(text) })
      reply(requests.length, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { base, requests, close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() }) }
}

const json = (res: import('node:http').ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

describe('the action calls the page makes', () => {
  const bridges: Array<() => Promise<void>> = []
  afterEach(async () => {
    vi.unstubAllGlobals()
    await Promise.all(bridges.splice(0).map((close) => close()))
  })

  /** The page's `api` with the hub address in the page shell pointing at the fake server (row actions go to the hub), and relative bridge paths on the same server. */
  async function pageApi(reply: Parameters<typeof fakeBridge>[0]) {
    const bridge = await fakeBridge(reply)
    bridges.push(bridge.close)
    const real = globalThis.fetch
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => real(typeof input === 'string' && input.startsWith('/') ? `${bridge.base}${input}` : input, init))
    vi.stubGlobal('document', { getElementById: () => ({ textContent: JSON.stringify({ url: bridge.base, token: TOKEN }) }) })
    vi.resetModules()
    const { api } = await import('../../src/page/api.js')
    return { api, requests: bridge.requests }
  }

  it('posts one JSON body {...args, requestId} to the hub verb of the row and returns the thread the row runs on', async () => {
    const { api, requests } = await pageApi((_, res) => json(res, 200, { key: 'story:acme/app#7', state: { kind: 'busy', work: { kind: 'running', thread: { threadId: 't-1' } } } }))
    const out = await api.act('story:acme/app#7', 'start', { model: 'sonnet-5' } as never)
    expect(out).toEqual({ ok: true, status: 200, result: { threadId: 't-1' } })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.method).toBe('POST')
    expect(requests[0]?.url).toBe(`/api/rows/${encodeURIComponent('story:acme/app#7')}:start`)
    expect(requests[0]?.body).toMatchObject({ model: 'sonnet-5' })
    expect(typeof (requests[0]?.body as { requestId?: unknown }).requestId).toBe('string')
  })

  it('answers a verb that writes with the row the hub returns', async () => {
    const { api } = await pageApi((_, res) => json(res, 200, { key: 'k' }))
    expect(await api.act('k', 'snooze', undefined)).toEqual({ ok: true, status: 200, result: { key: 'k' } })
  })

  it('carries the hub message of a 409 and of any other refusal', async () => {
    const reasons = await pageApi((_, res) => json(res, 409, { name: 'Conflict', message: 'already started elsewhere', code: 409 }))
    expect(await reasons.api.act('k', 'start', undefined)).toEqual({ ok: false, status: 409, message: 'already started elsewhere' })
    const errors = await pageApi((_, res) => json(res, 500, { name: 'GeneralError', message: 'T3 unreachable', code: 500 }))
    expect(await errors.api.act('k', 'start', undefined)).toEqual({ ok: false, status: 500, message: 'T3 unreachable' })
  })

  it('marks a proxy timeout and a dropped connection as unanswered', async () => {
    const timeout = await pageApi((_, res) => { res.writeHead(504); res.end() })
    expect(await timeout.api.act('k', 'start', undefined)).toMatchObject({ ok: false, status: 504, unanswered: true })
    const dropped = await pageApi((_, res) => res.destroy())
    expect(await dropped.api.act('k', 'start', undefined)).toMatchObject({ ok: false, status: 0, unanswered: true })
  })

  it('resends the same body after a 503 with Retry-After, so the hub can dedupe on requestId', async () => {
    const { api, requests } = await pageApi((n, res) => (n === 1 ? json(res, 503, { error: 'draining' }, { 'retry-after': '0' }) : json(res, 200, { key: 'k' })))
    expect(await api.act('k', 'start', undefined)).toEqual({ ok: true, status: 200, result: { key: 'k' } })
    expect(requests).toHaveLength(2)
    expect(requests[1]?.body).toEqual(requests[0]?.body)
  }, 10_000)

  it('posts refresh and fix to the hub and the pref write to the hub', async () => {
    // docketship#2362: the page names a hub, so Refresh and the toast's Fix go to its system:refresh and system:fix-error.
    const { api, requests } = await pageApi((_, res) => json(res, 200, { threadId: 't-fix' }))
    await api.refresh()
    expect(await api.fixError({ message: 'm' } as never)).toEqual({ threadId: 't-fix' })
    await api.savePref('picker.groupBy', 'epic')
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual(['POST /api/system:refresh', 'POST /api/system:fix-error', 'POST /api/me/prefs'])
    expect(requests[2]?.body).toEqual({ key: 'picker.groupBy', value: 'epic' })
  })

  it('posts refresh and fix to the bridge\'s routes when the page names no hub', async () => {
    const bridge = await fakeBridge((_, res) => json(res, 200, { threadId: 't-fix' }))
    bridges.push(bridge.close)
    const real = globalThis.fetch
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => real(typeof input === 'string' && input.startsWith('/') ? `${bridge.base}${input}` : input, init))
    vi.stubGlobal('document', { getElementById: () => null })
    vi.resetModules()
    const { api } = await import('../../src/page/api.js')
    await api.refresh()
    expect(await api.fixError({ message: 'm' } as never)).toEqual({ threadId: 't-fix' })
    expect(bridge.requests.map((r) => `${r.method} ${r.url}`)).toEqual(['POST /api/refresh', 'POST /api/errors/fix'])
  })

  it('reads rows through the hub address the bridge wrote into the page', async () => {
    const { base } = await startPageHub()
    vi.stubGlobal('document', { getElementById: () => ({ textContent: JSON.stringify({ url: base, token: TOKEN }) }) })
    vi.resetModules()
    const { api, fetchRowLog } = await import('../../src/page/api.js')
    expect((await api.loadRows()).rows).toHaveLength(2)
    expect(await fetchRowLog('story:acme/app#7')).toBe('')
    vi.unstubAllGlobals()
  })

  it('throws a named error when the bridge wrote no hub address into the page', async () => {
    vi.resetModules()
    const { api } = await import('../../src/page/api.js')
    expect(() => api.loadRows()).toThrow(/DOCKETSHIP_HUB_URL/)
  })
})
