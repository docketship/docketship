import { createHubApp, readOnlyView } from '../../../packages/hub/src/index.ts'
import { createRowLogWrites, createRowWrites } from '../../../packages/hub/src/row-writes.ts'
import { createNodeRowLogArchive, readRowLogArchive } from '../../../packages/hub/src/rows/row-log-archive.js'
import { createRowLog } from '../../../packages/hub/src/rows/row-log.js'
import { readAllSharedRowLog, readRowLogAutostarts, ROW_LOG_SUBJECT_SET } from '../../../packages/hub/src/rows/shared-row-log.ts'
import type { Facts, Row } from '../../../src/core/model.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { listenHub } from '../../helpers/hub-listen.js'
import { tmpDir } from '../../helpers/tmp.js'
import type { Server } from 'node:http'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'



// ===== row-log-autostarts.test.ts =====
{
// The hub's row log appends each accepted autostart `start` to `rowlog-autostarts:<host>`, the stream the bridge's hourly autostart count reads (src/app/core.ts).
// Before this test, the hub's scoped store refused that stream, so every autostart warned "entries are not reaching the shared store" and the stream stayed empty.

const AT = '2026-11-26T22:00:00.000Z'
const autostart = { op: 'start', requestId: 'req-auto-1', actor: 'autostart' as const, durationMs: 40, outcome: 'accepted' as const, httpStatus: 202, args: { autostart: true } }

afterEach(() => vi.restoreAllMocks())

describe('hub row log: autostart stream', () => {
  for (const [name, build] of [
    ['createRowWrites', createRowWrites],
    ['createRowLogWrites', createRowLogWrites],
  ] as const) {
    it(`${name} appends an accepted autostart start to rowlog-autostarts:<host> without a refused write`, async () => {
      const warned: string[] = []
      vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => void warned.push(args.map(String).join(' ')))
      const store = createMemoryStateStore()
      const writes = build({ store, now: () => new Date(AT), warn: (m: string) => void warned.push(m), host: 'hub-test' })
      await writes.recordAttempt('Acme/App#7', autostart)
      await writes.stop()
      expect(warned.filter((w) => w.includes('rowlog-autostarts'))).toEqual([])
      expect(await readRowLogAutostarts(store, 'hub-test', 10)).toEqual([AT])
    })
  }
})
}

// ===== row-log-pr-status.test.ts =====
{
// STL-10: a story in review logs the status of its closing PR (`prStatus`) and the PRs' subjects (`closes`) in its core snapshot, so a lifecycle can tell PR & CI from Merge. A change of the PR's status alone writes
// a transition. The log is a real one (`createRowLog` over `createNodeRowLogArchive` in a temp directory).

const REPO = 'acme/app'
const NOW = '2026-11-19T10:00:00.000Z'

function row(key: string, kind: Row['kind'], facts: Facts, decided?: Row['decided']): Row {
  return {
    key,
    kind,
    repo: REPO,
    title: key,
    url: '',
    state: { kind: 'idle', facts, t3: 'ok' },
    presentation: { section: 'needs-you', label: 'x', actions: [] },
    annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false },
    hidden: false,
    ...(decided === undefined ? {} : { decided }),
  }
}

const inReview = (n: number): Facts => ({ kind: 'in-review', prs: [{ repo: REPO, number: n, url: `https://github.com/${REPO}/pull/${n}` }] })

async function observe(passes: Row[][]): Promise<Array<Record<string, unknown>>> {
  const dir = tmpDir('row-log-pr-status-')
  let minute = 0
  const log = createRowLog(createMemoryStateStore(), () => new Date(Date.parse(NOW) + minute * 60_000).toISOString(), 'host-a', createNodeRowLogArchive(dir, () => undefined))
  for (const rows of passes) {
    log.observeCore(rows)
    await log.flush()
    minute += 10
  }
  const entries = await readRowLogArchive(dir, { subject: `${REPO}#7`, since: '2026-11-01T00:00:00.000Z' })
  return entries.filter((entry) => entry.layer === 'core' && entry.kind === 'transition').map((entry) => entry.entry)
}

describe('row log: the PR status of a story in review', () => {
  it('records prStatus and closes on the story snapshot, and writes a transition when only the PR status changes', async () => {
    const story = row(`story:${REPO}#7`, 'story', inReview(70), { by: 'in-review', state: 'InReview' })
    const entries = await observe([
      [story, row(`pr:${REPO}#70`, 'pr', { kind: 'checking' })],
      [story, row(`pr:${REPO}#70`, 'pr', { kind: 'red', why: ['checks'] })],
      [story, row(`pr:${REPO}#70`, 'pr', { kind: 'red', why: ['checks'] })],
      [story, row(`pr:${REPO}#70`, 'pr', { kind: 'mergeable' })],
    ])
    expect(entries.map((entry) => (entry.after as { prStatus?: string }).prStatus)).toEqual(['Checking', 'Red', 'Mergeable'])
    expect(entries[0]).toMatchObject({ after: { state: 'InReview', closes: [`${REPO}#70`] } })
  })

  it('leaves prStatus off when the PR has no row, and off a story that is not in review', async () => {
    const story = row(`story:${REPO}#7`, 'story', inReview(70), { by: 'in-review', state: 'InReview' })
    const ready = row(`story:${REPO}#7`, 'story', { kind: 'ready' }, { by: 'ready', state: 'Ready' })
    const [first] = await observe([[story]])
    expect(first?.after).not.toHaveProperty('prStatus')
    const [second] = await observe([[ready]])
    expect(second?.after).not.toHaveProperty('prStatus')
    expect(second?.after).not.toHaveProperty('closes')
  })
})
}

// ===== row-log-all.test.ts =====
{
// docketship#3881: `GET /api/row-log` serves the row log of every subject, so `audit`, `audit-daily` and `row-log audit` read the hub and not the shared store.

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

async function setup() {
  const store = createMemoryStateStore()
  const seed = async (subject: string, layer: 'core' | 'action', at: string, kind: 'transition' | 'attempt', entry: Record<string, unknown>) => {
    await store.append(`rowlog:${layer}:${subject}`, { at, kind, layer, entry })
    await store.putRecords(ROW_LOG_SUBJECT_SET, { [subject]: at })
  }
  await seed('acme/a#1', 'core', '2026-11-06T10:00:00.000Z', 'transition', { before: null, after: { section: 'active' } })
  await seed('acme/a#1', 'action', '2026-11-06T11:00:00.000Z', 'attempt', { op: 'start', outcome: 'failed' })
  await seed('acme/b#2', 'action', '2026-11-07T11:00:00.000Z', 'attempt', { op: 'start', outcome: 'accepted' })
  const app = createHubApp({ token: TOKEN, version: '1', allRowLog: (query) => readAllSharedRowLog(readOnlyView(store), query) })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return { store, base }
}

type Body = { entries: Array<{ subject: string; entry: { layer: string; at: string } }> }

describe('hub GET /api/row-log', () => {
  it('returns every subject\'s entries oldest first, equal to a direct read of the store', async () => {
    const { store, base } = await setup()
    const res = await fetch(`${base}/api/row-log`, { headers: auth })
    expect(res.status).toBe(200)
    const body = (await res.json()) as Body
    expect(body.entries.map((e) => `${e.subject} ${e.entry.layer}`)).toEqual(['acme/a#1 core', 'acme/a#1 action', 'acme/b#2 action'])
    expect(body).toEqual({ entries: await readAllSharedRowLog(readOnlyView(store)) })
  })

  it('filters by since, until, subjectPrefix and layers', async () => {
    const { base } = await setup()
    const get = async (query: string) => ((await (await fetch(`${base}/api/row-log?${query}`, { headers: auth })).json()) as Body).entries.map((e) => `${e.subject} ${e.entry.layer}`)
    expect(await get(`subjectPrefix=${encodeURIComponent('acme/b#')}`)).toEqual(['acme/b#2 action'])
    expect(await get('since=2026-11-06T10:30:00.000Z&until=2026-11-07T00:00:00.000Z')).toEqual(['acme/a#1 action'])
    expect(await get('layers=core')).toEqual(['acme/a#1 core'])
    expect(await get('layers=core,action&subjectPrefix=acme%2Fa%23')).toEqual(['acme/a#1 core', 'acme/a#1 action'])
  })

  it('latest=1 returns each subject\'s newest entry of each layer, oldest first (#4191)', async () => {
    const { store, base } = await setup()
    await store.append('rowlog:core:acme/a#1', { at: '2026-11-08T10:00:00.000Z', kind: 'transition', layer: 'core', entry: { before: { section: 'active' }, after: { section: 'review' } } })
    const get = async (query: string) => ((await (await fetch(`${base}/api/row-log?${query}`, { headers: auth })).json()) as Body).entries.map((e) => `${e.subject} ${e.entry.layer} ${e.entry.at}`)
    expect(await get('layers=core&latest=1')).toEqual(['acme/a#1 core 2026-11-08T10:00:00.000Z'])
    expect(await get('latest=1')).toEqual(['acme/a#1 action 2026-11-06T11:00:00.000Z', 'acme/b#2 action 2026-11-07T11:00:00.000Z', 'acme/a#1 core 2026-11-08T10:00:00.000Z'])
    expect((await fetch(`${base}/api/row-log?latest=2`, { headers: auth })).status).toBe(400)
  })

  it('answers 401 without a token and 400 to an unknown layer or query key', async () => {
    const { base } = await setup()
    expect((await fetch(`${base}/api/row-log`)).status).toBe(401)
    expect((await fetch(`${base}/api/row-log?layers=bogus`, { headers: auth })).status).toBe(400)
    expect((await fetch(`${base}/api/row-log?bogus=1`, { headers: auth })).status).toBe(400)
  })

  it('answers an empty list when the hub has no row log reader', async () => {
    const app = createHubApp({ token: TOKEN, version: '1' })
    const { server, base } = await listenHub(app)
    servers.push(server)
    expect(await (await fetch(`${base}/api/row-log`, { headers: auth })).json()).toEqual({ entries: [] })
  })
})
}
