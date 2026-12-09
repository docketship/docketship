// The hub API follows the plan's Feathers rules (docs/architecture/topology.md "Hub API"): every find takes the Feathers query syntax and returns
// {total,limit,skip,data}; a single record is a get; a write returns the resource. One describe per gap James found in packages/hub/openapi.yaml.
// No test spawns `gh` or reaches the network: the GitHub port, the broker and the agent are fakes.
import type { Server } from 'node:http'
import { WebSocket } from 'ws'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { serviceMethods } from '../../../packages/hub/src/app.ts'
import { serviceSchemas } from '../../../packages/hub/src/schemas.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.js'
import type { GitHubPort } from '../../../src/ports/types.js'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
const json = { ...auth, 'Content-Type': 'application/json' }
const NOW = new Date('2026-11-05T12:00:00.000Z')
const APP = 'acme/app'
const T1 = '2026-11-04T08:00:00.000Z'
const T2 = '2026-11-04T09:00:00.000Z'
const SHA_40 = 'a'.repeat(40)
const SHA_41 = 'c'.repeat(40)

const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'tok', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'tok', expiresAt: Date.UTC(2030, 0, 1), cached: false }) }

const issueOf = (number: number, title: string): MirrorIssue => ({
  number, title, state: 'open', stateReason: null, body: `body ${number}`, url: `https://github.com/${APP}/issues/${number}`,
  updatedAt: number === 7 ? T1 : T2, createdAt: T1, labels: [{ name: 'story', color: '0e8a16' }], comments: [],
})
const prOf = (number: number, headRef: string, headSha: string, checks: MirrorPr['checks']): MirrorPr => ({
  number, title: `feat: ${headRef}`, state: 'open', draft: false, baseRef: 'develop', headRef, headSha, updatedAt: number === 40 ? T1 : T2, labels: [], checks,
})

const servers: Server[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

/** The check runs the fake `gh` answers for `SHA_40`, one JSON object per line as the hub's `--jq` filter prints them. */
const RUNS_40 = [
  { name: 'typecheck', status: 'completed', conclusion: 'success', startedAt: T1, completedAt: T2, detailsUrl: 'https://github.com/acme/app/actions/runs/1/job/1' },
  { name: 'test', status: 'completed', conclusion: 'failure', startedAt: T1, completedAt: T2, detailsUrl: null },
  { name: 'e2e', status: 'in_progress', conclusion: null, startedAt: T2, completedAt: null, detailsUrl: null },
]

/** The legacy commit statuses the fake `gh` answers for `SHA_40`, one JSON object per line as the hub's `--jq` filter prints them (#4029). */
const STATUSES_40 = [
  { context: 'ci/legacy-lint', state: 'success', description: 'lint passed', targetUrl: 'https://ci.example.test/lint/1', createdAt: T1, updatedAt: T2 },
  { context: 'deploy/preview', state: 'pending', description: null, targetUrl: null, createdAt: T2, updatedAt: T2 },
]

/** The `gh` calls the fake saw: a `check-runs` read answers `RUNS_40`, a commit `status` read answers `STATUSES_40`, any other call answers `{}`. */
const fakeGh = () => {
  const calls: string[][] = []
  const gh: Pick<GitHubPort, 'run'> = {
    async run(args) {
      calls.push([...args])
      const lines = (rows: readonly object[]) => rows.map((row) => JSON.stringify(row)).join('\n')
      if (args.some((arg) => arg.includes(`commits/${SHA_40}/check-runs`))) return { stdout: lines(RUNS_40), stderr: '' }
      if (args.some((arg) => arg.includes(`commits/${SHA_40}/status`))) return { stdout: lines(STATUSES_40), stderr: '' }
      return { stdout: '{}', stderr: '' }
    },
  }
  return { gh, calls }
}

const startHub = async () => {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  await mirror.saveIssues(APP, [issueOf(7, 'Seven'), issueOf(8, 'Eight')], [7, 8], [])
  await mirror.savePrs(APP, [prOf(40, 'story/7-health', SHA_40, 'failure'), prOf(41, 'story/8-other', SHA_41, 'success')], [40, 41], [])
  await mirror.saveMeta(APP, { repo: APP, defaultBranch: 'develop', etag: null })
  const { gh, calls } = fakeGh()
  const github = createHubGithub({
    store: state,
    repos: [APP],
    gh,
    broker,
    cooldownMs: 0,
    readGraph: async (repo) => ({ graph: { repo, defaultBranch: 'develop', issues: [] }, cost: { total: 1, requests: 1, remaining: 4999 } }),
    readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
  })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 2000, log: () => undefined, newId: () => `req-${Math.random().toString(36).slice(2)}` })
  const app = createHubApp({ token: TOKEN, version: '1', github, link, allowCommands: true, rows: { now: () => NOW }, health: { projects: () => [{ dir: '/work/app', repo: APP }] } })
  const { server, port, base } = await listenHub(app)
  servers.push(server)
  return { app, base, port, calls }
}

const threadOf = (threadId: string, title: string, updatedAt: string) => ({
  threadId, title, projectId: null, createdAt: T1, updatedAt, settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null,
  parentThreadId: null, runs: [], messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null,
})

/** A raw agent: says hello, reports two threads, and answers every command with an empty ok reply. */
const connectAgent = async (port: number): Promise<void> => {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: auth })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as { kind: string; requestId?: string }
    if (typeof message.requestId === 'string') socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: {} }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: null, bootId: 'b', lastSeq: 0 }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [threadOf('thr-a', 'alpha', T1), threadOf('thr-b', 'beta', T2)] }))
}

interface Page<T> { total: number; limit: number; skip: number; data: T[] }
const read = async <T>(base: string, path: string): Promise<{ status: number; body: T }> => {
  const res = await fetch(`${base}${path}`, { headers: auth })
  return { status: res.status, body: (await res.json()) as T }
}
const until = async <T>(load: () => Promise<T>, done: (value: T) => boolean): Promise<T> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = await load()
    if (done(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('condition not met')
}
const keysOf = (page: Page<Record<string, unknown>>): string[][] => page.data.map((item) => Object.keys(item).sort())

describe('gap 1: find services honour the shared Feathers query ($select, $or, per-field operators)', () => {
  it('rows: $select trims each row, $or unions two filters, a field operator filters, and the repo/kind/section/project filters still work', async () => {
    const { base } = await startHub()
    const all = (await read<Page<{ key: string; kind: string }>>(base, '/api/rows?$limit=100')).body
    expect(all.total).toBeGreaterThanOrEqual(3)
    const story = all.data.find((row) => row.kind === 'story')
    const pr = all.data.find((row) => row.kind === 'pr')
    expect(story).toBeDefined()
    expect(pr).toBeDefined()

    const selected = await read<Page<Record<string, unknown>>>(base, '/api/rows?$limit=100&$select[]=key&$select[]=kind')
    expect(selected.status).toBe(200)
    expect(keysOf(selected.body).every((keys) => keys.join() === 'key,kind')).toBe(true)

    const either = await read<Page<{ key: string }>>(base, `/api/rows?$or[0][key]=${encodeURIComponent(story?.key ?? '')}&$or[1][key]=${encodeURIComponent(pr?.key ?? '')}`)
    expect(either.status).toBe(200)
    expect(either.body.data.map((row) => row.key).sort()).toEqual([story?.key, pr?.key].sort())

    const without = await read<Page<{ key: string }>>(base, `/api/rows?$limit=100&key[$ne]=${encodeURIComponent(story?.key ?? '')}`)
    expect(without.body.total).toBe(all.total - 1)
    const only = await read<Page<{ key: string }>>(base, `/api/rows?key[$in][]=${encodeURIComponent(pr?.key ?? '')}`)
    expect(only.body.data.map((row) => row.key)).toEqual([pr?.key])

    const kinds = await read<Page<{ kind: string }>>(base, '/api/rows?kind=pr&repo=ACME/app&$limit=100')
    expect(kinds.body.data.every((row) => row.kind === 'pr')).toBe(true)
  })

  it('threads: $select, $or and a field operator work on the held threads', async () => {
    const { base, port } = await startHub()
    await connectAgent(port)
    await until(() => read<Page<unknown>>(base, '/api/threads'), (r) => r.body.total === 2)

    const selected = await read<Page<Record<string, unknown>>>(base, '/api/threads?$select[]=threadId&$select[]=title')
    expect(selected.status).toBe(200)
    expect(keysOf(selected.body)).toEqual([['threadId', 'title'], ['threadId', 'title']])

    const either = await read<Page<{ threadId: string }>>(base, '/api/threads?$or[0][threadId]=thr-a&$or[1][title]=beta')
    expect(either.body.data.map((t) => t.threadId).sort()).toEqual(['thr-a', 'thr-b'])
    const recent = await read<Page<{ threadId: string }>>(base, `/api/threads?updatedAt[$gt]=${T1}`)
    expect(recent.body.data.map((t) => t.threadId)).toEqual(['thr-b'])
    const named = await read<Page<{ threadId: string }>>(base, '/api/threads?threadId[$nin][]=thr-a')
    expect(named.body.data.map((t) => t.threadId)).toEqual(['thr-b'])
    expect((await read<Page<unknown>>(base, '/api/threads?machineId=beta')).body.total).toBe(2)
  })

  it('issues: $select, $or and number operators work, and the label filter still works', async () => {
    const { base } = await startHub()
    const selected = await read<Page<Record<string, unknown>>>(base, '/api/repos/acme/app/issues?$select[]=number&$select[]=title')
    expect(selected.status).toBe(200)
    expect(keysOf(selected.body)).toEqual([['number', 'title'], ['number', 'title']])

    const either = await read<Page<{ number: number }>>(base, '/api/repos/acme/app/issues?$or[0][number]=7&$or[1][title]=Eight')
    expect(either.body.data.map((i) => i.number).sort()).toEqual([7, 8])
    const above = await read<Page<{ number: number }>>(base, '/api/repos/acme/app/issues?number[$gt]=7')
    expect(above.body.data.map((i) => i.number)).toEqual([8])
    const labelled = await read<Page<{ number: number }>>(base, '/api/repos/acme/app/issues?label=story')
    expect(labelled.body.total).toBe(2)
  })

  it('pulls: $select, $or and string operators work, and the state filter still works', async () => {
    const { base } = await startHub()
    const selected = await read<Page<Record<string, unknown>>>(base, '/api/repos/acme/app/pulls?$select[]=number&$select[]=headRef')
    expect(selected.status).toBe(200)
    expect(keysOf(selected.body)).toEqual([['headRef', 'number'], ['headRef', 'number']])

    const either = await read<Page<{ number: number }>>(base, '/api/repos/acme/app/pulls?$or[0][number]=40&$or[1][headRef]=story/8-other')
    expect(either.body.data.map((p) => p.number).sort()).toEqual([40, 41])
    const notFailing = await read<Page<{ number: number }>>(base, '/api/repos/acme/app/pulls?checks[$ne]=failure')
    expect(notFailing.body.data.map((p) => p.number)).toEqual([41])
    const open = await read<Page<{ number: number }>>(base, '/api/repos/acme/app/pulls?state=open')
    expect(open.body.total).toBe(2)
  })
})

describe('review fixes', () => {
  it('$select keeps the record id: title alone returns title plus the id on rows, threads, issues and pulls', async () => {
    const { base, port } = await startHub()
    await connectAgent(port)
    await until(() => read<Page<unknown>>(base, '/api/threads'), (r) => r.body.total === 2)
    const cases: Array<[string, string, string[]]> = [
      ['/api/rows?$select[]=title', 'rows', ['key', 'title']],
      ['/api/threads?$select[]=title', 'threads', ['threadId', 'title']],
      ['/api/repos/acme/app/issues?$select[]=title', 'issues', ['number', 'title']],
      ['/api/repos/acme/app/pulls?$select[]=title', 'pulls', ['number', 'title']],
    ]
    for (const [path, name, keys] of cases) {
      const res = await read<Page<Record<string, unknown>>>(base, path)
      expect(res.status, name).toBe(200)
      expect(res.body.data.length, name).toBeGreaterThan(0)
      expect(keysOf(res.body).every((got) => got.join() === [...keys].sort().join()), name).toBe(true)
    }
  })

  it('an empty value on a numeric query field is a 400, not 0', async () => {
    const { base } = await startHub()
    expect((await read<unknown>(base, '/api/repos/acme/app/issues?number=')).status).toBe(400)
    expect((await read<unknown>(base, '/api/repos/acme/app/pulls?number[$gt]=')).status).toBe(400)
    expect((await read<unknown>(base, '/api/rows?number=')).status).toBe(400)
    expect((await read<unknown>(base, '/api/repos/acme/app/issues?number=7')).status).toBe(200)
  })
})

describe('gap 2: health is system.get("health")', () => {
  it('has no system/health service, declares get on system, and still serves GET /api/system/health with the project query', async () => {
    const { app, base } = await startHub()
    expect(Object.keys(serviceSchemas)).not.toContain('system/health')
    expect(Object.keys(serviceMethods(app))).not.toContain('api/system/health')
    expect(serviceMethods(app)['api/system']).toEqual(expect.arrayContaining(['get', 'refresh']))

    const health = await read<Record<string, unknown>>(base, '/api/system/health')
    expect(health.status).toBe(200)
    expect(Object.keys(health.body).sort()).toEqual(['asOf', 'autoMergeNoPrRows', 'automations', 'buildError', 'cards', 'down', 'environmentLabels', 'environments', 'github', 'relay', 'store', 't3', 'tier', 'unreachable'])
    const scoped = await read<{ tier: Record<string, unknown> }>(base, '/api/system/health?project=/work/other')
    expect(scoped.status).toBe(200)
    expect(Object.keys(scoped.body.tier)).toEqual([])
    expect((await read<{ name: string }>(base, '/api/system/nope')).status).toBe(404)
  })
})

describe('gap 3: pulls/{number}/checks lists the check runs and commit statuses of the PR head the mirror holds', () => {
  it('serves GET pulls/{number} with the aggregate state and pulls/{number}/checks with the runs and the commit statuses, each read once on the head sha', async () => {
    const { base, calls } = await startHub()
    const pull = await read<{ number: number; headSha: string; checks: string }>(base, '/api/repos/acme/app/pulls/40')
    expect(pull.body).toMatchObject({ number: 40, headSha: SHA_40, checks: 'failure' })
    expect(calls).toEqual([])

    const checks = await read<{ number: number; headSha: string; state: string; runs: unknown[]; statuses: unknown[] }>(base, '/api/repos/acme/app/pulls/40/checks')
    expect(checks.status).toBe(200)
    expect(checks.body).toEqual({ number: 40, headSha: SHA_40, state: 'failure', runs: RUNS_40, statuses: STATUSES_40 })
    expect(calls).toHaveLength(2)
    expect(calls[0]).toContain(`repos/acme/app/commits/${SHA_40}/check-runs?per_page=100`)
    expect(calls[1]).toContain(`repos/acme/app/commits/${SHA_40}/status?per_page=100`)
    expect(Object.keys(serviceSchemas)).toContain('repos/:owner/:name/pulls/:number/checks')
  })

  it('answers 404 for a repo the hub does not serve and 400 for a number that is not positive', async () => {
    const { base } = await startHub()
    expect((await read<unknown>(base, '/api/repos/other/unregistered/pulls/40/checks')).status).toBe(404)
    expect((await read<unknown>(base, '/api/repos/acme/app/pulls/0/checks')).status).toBe(400)
  })
})

describe('gap 4: thread verbs return the thread record', () => {
  const post = (base: string, path: string, body: unknown = {}): Promise<Response> => fetch(`${base}${path}`, { method: 'POST', headers: json, body: JSON.stringify(body) })

  it('settle, interrupt, message and open return the thread as the hub holds it', async () => {
    const { base, port } = await startHub()
    await connectAgent(port)
    await until(() => read<Page<unknown>>(base, '/api/threads'), (r) => r.body.total === 2)

    for (const [verb, body] of [['settle', {}], ['interrupt', {}], ['message', { text: 'hello' }], ['open', {}]] as const) {
      const res = await post(base, `/api/threads/thr-a:${verb}`, body)
      expect(res.status, verb).toBe(200)
      expect(await res.json(), verb).toMatchObject({ threadId: 'thr-a', title: 'alpha', machineId: 'beta', stale: false })
    }
  })

  it('delete returns the removed record', async () => {
    const { base, port } = await startHub()
    await connectAgent(port)
    await until(() => read<Page<unknown>>(base, '/api/threads'), (r) => r.body.total === 2)
    const before = (await read<unknown>(base, '/api/threads/thr-b')).body

    const res = await post(base, '/api/threads/thr-b:delete')

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(before)
  })
})
