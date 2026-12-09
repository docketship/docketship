// docketship#2362: the hub serves the bridge routes the page still called: `POST /api/system:fix-error`, `POST /api/system:presence`, `POST /api/system:refresh`, and the repo switches and read health
// behind the Settings card (`GET /api/repo-settings`, `POST /api/repo-settings:switch`), which replace the bridge's `/api/repos` and `/api/sync`. The rows run over the real agent link
// with fake agents (tests/helpers/hub-rig.ts); the app-only tests use `createHubApp`. No test spawns `gh` or reaches T3.
import type { Server } from 'node:http'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createHubApp, type HubOptions } from '../../../packages/hub/src/app.ts'
import { listenHub } from '../../helpers/hub-listen.js'
import { rig, stopRigs, threadOf, type Rig } from '../../helpers/hub-rig.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const SELF = 'docketship/docketship'

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})
afterEach(stopRigs)

const appBase = async (overrides: Partial<HubOptions> = {}): Promise<string> => {
  const { server, base } = await listenHub(createHubApp({ token: TOKEN, version: '1', ...overrides }))
  servers.push(server)
  return base
}
const post = (base: string, path: string, body: unknown): Promise<Response> => fetch(`${base}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body) })

describe('system:presence', () => {
  it('hands the page id and visibility to the hub, and answers 200', async () => {
    const seen: Array<[string, boolean]> = []
    const base = await appBase({ presence: (clientId, visible) => void seen.push([clientId, visible]) })
    const res = await post(base, '/api/system:presence', { clientId: 'tab-1', visible: true })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    await post(base, '/api/system:presence', { clientId: 'tab-1', visible: false })
    expect(seen).toEqual([['tab-1', true], ['tab-1', false]])
  })

  it('answers 400 to a body with no clientId or a non-boolean visible, and calls nothing', async () => {
    const seen: unknown[] = []
    const base = await appBase({ presence: (...args) => void seen.push(args) })
    expect((await post(base, '/api/system:presence', { visible: true })).status).toBe(400)
    expect((await post(base, '/api/system:presence', { clientId: 'tab-1', visible: 'yes' })).status).toBe(400)
    expect(seen).toEqual([])
  })

  it('needs the bearer token', async () => {
    const base = await appBase()
    expect((await fetch(`${base}/api/system:presence`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(401)
  })
})

describe('system:refresh', () => {
  it('runs the hub refresh once and answers queued', async () => {
    let runs = 0
    const base = await appBase({ refresh: () => void (runs += 1) })
    const res = await post(base, '/api/system:refresh', {})
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ queued: true })
    expect(runs).toBe(1)
  })
})

describe('system:refresh on a served hub', () => {
  it('answers queued without waiting for the repo reads, and the hub keeps serving rows', async () => {
    const r = await rig()
    const res = await post(r.hub.url, '/api/system:refresh', {})
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ queued: true })
    expect(await rowCount(r)).toBeGreaterThan(0)
  })
})

const fixBody = { key: 'toast-1', text: 'Could not read the registry', detail: 'ENOENT /x' }
const fix = (r: Rig, body: unknown = fixBody): Promise<Response> => post(r.hub.url, '/api/system:fix-error', body)

describe('errors:fix', () => {
  // #4011: `errors` moved into the `system` group, so its former top-level path is gone.
  it('serves nothing at the former top-level path /api/errors:fix', async () => {
    const r = await rig({ repos: [SELF] })
    expect((await post(r.hub.url, '/api/errors:fix', fixBody)).status).toBe(404)
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('answers 403 and sends nothing when the hub is read-only', async () => {
    const r = await rig({ allowCommands: false, repos: [SELF] })
    expect((await fix(r)).status).toBe(403)
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('answers 400 to a body with no key or text', async () => {
    const r = await rig({ repos: [SELF] })
    expect((await fix(r, { text: 'x' })).status).toBe(400)
    expect((await fix(r, { key: 'k' })).status).toBe(400)
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('answers 409 when the hub does not serve the docketship repo', async () => {
    const r = await rig()
    const res = await fix(r)
    expect(res.status).toBe(409)
    expect(((await res.json()) as { message: string }).message).toContain(SELF)
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('launches an investigation for a Pace chip: the brief asks what changed and to report back without a pull request (James, 2026-11-11)', async () => {
    const r = await rig({ repos: [SELF] })
    const res = await fix(r, { key: 'pace:stories:2026-11-10', text: 'Stories done per day spiked 60% on 2026-11-10', detail: '76 against a 14-day median of 47.5', investigate: true })
    expect(res.status).toBe(200)
    const [sent] = r.machines.beta?.launches ?? []
    expect(sent?.brief).toContain('Investigate what the Docketship page shows: Stories done per day spiked 60% on 2026-11-10')
    expect(sent?.brief).toContain('76 against a 14-day median of 47.5')
    expect(sent?.brief).toContain('Report what changed in this thread')
    expect(sent?.brief).not.toContain('Fix the error')
    expect(await res.json()).toMatchObject({ threadId: sent?.threadId })
  })

  it('launches a Fix thread in the docketship checkout with the error text in its brief, and answers its thread id', async () => {
    const r = await rig({ repos: [SELF, 'acme/app'] })
    const res = await fix(r)
    expect(res.status).toBe(200)
    const [sent] = r.machines.beta?.launches ?? []
    expect(sent).toMatchObject({ kind: 'launch', launch: { subjectKey: expect.stringMatching(/^error:[0-9a-f]{8}$/) as string, kind: 'fix' }, worktree: { strategy: 'new', prepare: { repo: SELF, branchPrefix: 'fix' } } })
    expect(sent?.brief).toContain('Could not read the registry')
    expect(sent?.brief).toContain('ENOENT /x')
    expect(await res.json()).toMatchObject({ threadId: sent?.threadId })
  })

  it('gives the first press\'s thread back to a second press of the same toast', async () => {
    const r = await rig({ repos: [SELF, 'acme/app'] })
    const first = (await (await fix(r)).json()) as { threadId: string }
    const launched = r.machines.beta?.launches[0]
    // The agent now lists the thread it launched, on the launch's branch.
    r.machines.beta?.push([threadOf(1, 'p-beta', { threadId: first.threadId, branch: launched?.worktree?.branch ?? 'none' })])
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const page = (await (await fetch(`${r.hub.url}/api/threads?$limit=100`, { headers: auth })).json()) as { data: Array<{ threadId: string }> }
      if (page.data.some((t) => t.threadId === first.threadId)) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const second = (await (await fix(r)).json()) as { threadId: string; existing?: boolean }
    expect(second).toMatchObject({ threadId: first.threadId, existing: true })
    expect(r.machines.beta?.launches).toHaveLength(1)
  })
})

interface RepoSetting { repo: string; enabled: boolean; tracker: string; error: string | null; failingSince: string | null; rateLimited: boolean; rateLimitedResetAt: string | null; readAt: string | null }
const settings = async (r: Rig): Promise<RepoSetting[]> => (await (await fetch(`${r.hub.url}/api/repo-settings`, { headers: auth })).json()) as RepoSetting[]
const patchRepo = (r: Rig, repo: string, body: Record<string, unknown>): Promise<Response> => fetch(`${r.hub.url}/api/repo-settings:switch`, { method: 'POST', headers: auth, body: JSON.stringify({ repo, ...body }) })
const rowCount = async (r: Rig): Promise<number> => ((await (await fetch(`${r.hub.url}/api/rows?$limit=50`, { headers: auth })).json()) as { total: number }).total

describe('repo-settings', () => {
  it('lists every repo the hub serves with its switch, tracker and the health of its last GitHub read', async () => {
    const r = await rig({ repos: ['acme/app', 'acme/other'] })
    // The rig's hub has no GitHub reader, so its start-up backfill of each repo failed and the hub holds that failure.
    expect(await settings(r)).toEqual(['acme/app', 'acme/other'].map((repo) => ({ repo, enabled: true, tracker: `github ${repo}`, error: 'This hub has no GitHub reader configured', failingSince: '2026-11-06T12:00:00.000Z', rateLimited: false, rateLimitedResetAt: null, readAt: null })))
  })

  it('answers 403 to a switch change when the hub is read-only, and changes nothing', async () => {
    const r = await rig({ allowCommands: false })
    expect((await patchRepo(r, 'acme/app', { enabled: false })).status).toBe(403)
    expect((await settings(r))[0]?.enabled).toBe(true)
  })

  it('turns a repo off in the shared prefs, answers the list as it stands, and drops the repo\'s rows', async () => {
    const r = await rig()
    expect(await rowCount(r)).toBeGreaterThan(0)
    const res = await patchRepo(r, 'acme/app', { enabled: false })
    expect(res.status).toBe(200)
    expect(((await res.json()) as RepoSetting[]).map((s) => [s.repo, s.enabled])).toEqual([['acme/app', false]])
    expect(await r.raw.getRecords('prefs', ['repos:disabled'])).toEqual({ 'repos:disabled': { value: expect.stringContaining('acme/app') as string } })
    expect((await r.raw.readAfter('prefs:changes', '0', { waitMs: 0 })).map((e) => e.entry)).toEqual([{ key: 'repos:disabled' }])
    expect(await rowCount(r)).toBe(0)
    const back = await patchRepo(r, 'acme/app', { enabled: true })
    expect(((await back.json()) as RepoSetting[])[0]?.enabled).toBe(true)
    expect(await rowCount(r)).toBeGreaterThan(0)
  })

  it('answers 404 for a repo the hub does not serve and 400 for a body with no enabled boolean', async () => {
    const r = await rig()
    expect((await patchRepo(r, 'acme/nope', { enabled: false })).status).toBe(404)
    expect((await patchRepo(r, 'acme/app', {})).status).toBe(400)
    expect((await patchRepo(r, 'acme/app', { enabled: 'no' })).status).toBe(400)
  })
})
