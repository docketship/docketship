// docketship#2362: the page sends the error toast's Fix, the Refresh button, its presence and the repo switches to the hub, and reads the repo list and its health and the activity strip from it.
// A recording fetch stands in for the hub; the hub's own side is tests/integration/hub/hub-misc-routes.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHubReads } from '../../src/page/hub-reads.js'
import { createHubSettings } from '../../src/page/hub-settings.js'
import { createHubWrites } from '../../src/page/hub-writes.js'
import { sendPresence } from '../../src/page/presence.js'
import { syncHealthOf } from '../../src/page/settings-api.js'

const config = { url: 'https://hub.example/', token: 'tok' }
interface Call { url: string; method: string; headers: Record<string, string>; body: unknown; keepalive: boolean }
const calls: Call[] = []
const recording = (answer: (call: Call) => Response) =>
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call: Call = { url: String(input), method: init?.method ?? 'GET', headers: { ...(init?.headers as Record<string, string> | undefined) }, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined, keepalive: init?.keepalive === true }
    calls.push(call)
    return answer(call)
  })
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

afterEach(() => {
  calls.length = 0
  vi.unstubAllGlobals()
})

describe('hub writes', () => {
  it('posts an error toast to system:fix-error with the bearer token and answers the launched thread', async () => {
    vi.stubGlobal('fetch', recording(() => json({ threadId: 'thr-1' })))
    const result = await createHubWrites(config).fixError({ key: 'k', text: 'boom', detail: 'd' })
    expect(result).toEqual({ threadId: 'thr-1' })
    expect(calls).toEqual([{ url: 'https://hub.example/api/system:fix-error', method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer tok' }, body: { key: 'k', text: 'boom', detail: 'd' }, keepalive: false }])
  })

  it('throws the hub\'s message when system:fix-error is refused', async () => {
    vi.stubGlobal('fetch', recording(() => json({ message: 'this hub serves no GitHub repo docketship/docketship' }, 409)))
    await expect(createHubWrites(config).fixError({ key: 'k', text: 'boom' })).rejects.toThrow('this hub serves no GitHub repo docketship/docketship')
  })

  it('posts the Refresh button to system:refresh', async () => {
    vi.stubGlobal('fetch', recording(() => json({ queued: true })))
    await createHubWrites(config).refresh()
    expect(calls.map((c) => [c.method, c.url])).toEqual([['POST', 'https://hub.example/api/system:refresh']])
  })

  it('posts a repo switch to repo-settings:switch with the repo in the body and answers the list as it stands', async () => {
    const list = [{ repo: 'acme/app', enabled: false, tracker: 'github acme/app', readAt: null, error: null, failingSince: null, rateLimited: false, rateLimitedResetAt: null }]
    const switches = await createHubSettings(config, { fetch: recording(() => json(list)) }).setRepoEnabled('acme/app', false)
    expect(switches).toEqual(list)
    expect(calls).toMatchObject([{ url: 'https://hub.example/api/repo-settings:switch', method: 'POST', body: { repo: 'acme/app', enabled: false } }])
  })

  it('reads the offered repos from repo-settings/offered and posts an add to repo-settings:add', async () => {
    const offered = { offered: ['acme/tool'], problem: null }
    expect(await createHubSettings(config, { fetch: recording(() => json(offered)) }).offeredRepos()).toEqual(offered)
    const list = [{ repo: 'acme/tool', enabled: true }]
    expect(await createHubSettings(config, { fetch: recording(() => json(list)) }).addRepos(['acme/tool'])).toEqual(list)
    expect(calls.map((c) => [c.method, c.url])).toEqual([['GET', 'https://hub.example/api/repo-settings/offered'], ['POST', 'https://hub.example/api/repo-settings:add']])
    expect(calls[1]).toMatchObject({ body: { repos: ['acme/tool'] } })
  })

  it('throws the hub\'s message when a switch is refused', async () => {
    const settings = createHubSettings(config, { fetch: recording(() => json({ message: 'This hub is read-only: command verbs are disabled' }, 403)) })
    await expect(settings.setRepoEnabled('acme/app', false)).rejects.toThrow('read-only')
  })
})

describe('hub reads', () => {
  const setting = { repo: 'acme/app', enabled: true, tracker: 'github acme/app', readAt: '2026-11-07T10:00:00.000Z', error: null, failingSince: null, rateLimited: false, rateLimitedResetAt: null }

  it('reads the repo list from repo-settings and the activity feed from activity', async () => {
    const fetchImpl = recording((call) => json(call.url.endsWith('/api/system/activity') ? { machines: [], expected: ['beta'] } : [setting]))
    const reads = createHubReads(config, { fetch: fetchImpl })
    expect(await reads.repoSettings()).toEqual([setting])
    expect(await reads.activity()).toEqual({ machines: [], expected: ['beta'] })
    expect(calls.map((c) => [c.url, c.headers])).toEqual([['https://hub.example/api/repo-settings', { authorization: 'Bearer tok' }], ['https://hub.example/api/system/activity', { authorization: 'Bearer tok' }]])
  })

  it('throws the status of a refused read', async () => {
    const reads = createHubReads(config, { fetch: recording(() => json({}, 401)) })
    await expect(reads.repoSettings()).rejects.toMatchObject({ status: 401 })
  })
})

describe('Settings sync health from the hub', () => {
  const base = { tracker: 'github acme/app', readAt: null, error: null, failingSince: null, rateLimited: false, rateLimitedResetAt: null }

  it('shows each repo\'s last good read as its issue and PR read time, with no lease and no stale warning', () => {
    const health = syncHealthOf([{ ...base, repo: 'acme/app', enabled: true, readAt: '2026-11-07T10:00:00.000Z' }])
    expect(health).toEqual({
      repos: [{ repo: 'acme/app', tracker: 'github acme/app', issuesAt: '2026-11-07T10:00:00.000Z', prsAt: '2026-11-07T10:00:00.000Z', error: null, failingSince: null, rateLimitedResetAt: null, rateLimited: false }],
      stale: false,
      store: 'ok',
      leaseExpiresAt: null,
    })
  })

  it('carries a repo\'s read error, its start and a rate limit', () => {
    const health = syncHealthOf([
      { ...base, repo: 'acme/app', enabled: true, error: 'Could not resolve to a Repository', failingSince: '2026-11-07T09:00:00.000Z' },
      { ...base, repo: 'acme/other', enabled: true, rateLimited: true, rateLimitedResetAt: '2026-11-07T11:00:00.000Z', failingSince: '2026-11-07T09:30:00.000Z' },
    ])
    expect(health.repos).toMatchObject([
      { repo: 'acme/app', error: 'Could not resolve to a Repository', failingSince: '2026-11-07T09:00:00.000Z', rateLimited: false },
      { repo: 'acme/other', error: null, rateLimited: true, rateLimitedResetAt: '2026-11-07T11:00:00.000Z' },
    ])
  })
})

describe('presence', () => {
  it('posts to the hub\'s system:presence with the bearer token and keepalive when a hub is configured', () => {
    vi.stubGlobal('fetch', recording(() => json({ ok: true })))
    sendPresence('tab-1', config)(true)
    expect(calls).toEqual([{ url: 'https://hub.example/api/system:presence', method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer tok' }, body: { clientId: 'tab-1', visible: true }, keepalive: true }])
  })

  it('posts to the bridge\'s /api/presence when no hub is configured', () => {
    vi.stubGlobal('fetch', recording(() => new Response(null, { status: 204 })))
    sendPresence('tab-1', null)(false)
    expect(calls).toMatchObject([{ url: '/api/presence', method: 'POST', body: { clientId: 'tab-1', visible: false }, keepalive: true }])
  })
})

describe('a Merge press that only updated the branch (docketship#5139)', () => {
  it('answers `updating` when the hub says so in x-merge-updating, and the row otherwise', async () => {
    vi.stubGlobal('fetch', recording(() => new Response(JSON.stringify({ key: 'pr:acme/app#7' }), { status: 200, headers: { 'content-type': 'application/json', 'x-merge-updating': 'true' } })))
    expect(await createHubWrites(config).act('pr:acme/app#7', 'merge')).toMatchObject({ ok: true, result: { updating: true } })
    vi.stubGlobal('fetch', recording(() => json({ key: 'pr:acme/app#7' })))
    expect(await createHubWrites(config).act('pr:acme/app#7', 'merge')).toMatchObject({ ok: true, result: { key: 'pr:acme/app#7' } })
  })
})

describe('a press the hub refuses on a row that moved on', () => {
  const stale = { message: 'review is not available on this row' }
  const row = { key: 'pr:acme/app#7', presentation: { label: 'Checks running' } }

  it('reads the row once after a 409 "is not available on this row" and attaches it to the refusal', async () => {
    vi.stubGlobal('fetch', recording((call) => (call.method === 'POST' ? json(stale, 409) : json(row))))
    const res = await createHubWrites(config).act('pr:acme/app#7', 'review')
    expect(res).toMatchObject({ ok: false, status: 409, message: 'review is not available on this row', stale: { row } })
    expect(calls.map((c) => [c.method, c.url])).toEqual([['POST', 'https://hub.example/api/rows/pr%3Aacme%2Fapp%237:review'], ['GET', 'https://hub.example/api/rows/pr%3Aacme%2Fapp%237']])
  })

  it('reads the row after a 404 and attaches null when the row is gone', async () => {
    vi.stubGlobal('fetch', recording(() => json({ message: 'not found' }, 404)))
    const res = await createHubWrites(config).act('pr:acme/app#7', 'review')
    expect(res).toMatchObject({ ok: false, status: 404, stale: { row: null } })
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1)
  })

  it('reads no row for a 409 with any other message', async () => {
    vi.stubGlobal('fetch', recording(() => json({ message: 'merge needs green checks' }, 409)))
    const res = await createHubWrites(config).act('pr:acme/app#7', 'merge')
    expect(res).toMatchObject({ ok: false, status: 409 })
    expect('stale' in res).toBe(false)
    expect(calls).toHaveLength(1)
  })
})
