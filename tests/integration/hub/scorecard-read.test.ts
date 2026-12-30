// docketship#4097: `GET /api/scorecard?repo=&days=` answers the scorecard's day rows for the last N UTC days, oldest first (reqts/agent-scorecard.md, "Hub service `scorecard`").
// A real hub over an in-memory SQLite database; no `gh`, no T3.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { AuditEvent } from '../../../src/core/audit-drift.ts'
import type { ScorecardDelta, ScorecardMetric } from '../../../src/core/scorecard.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'

const TOKEN = 'test-token'
const NOW = Date.parse('2026-11-24T12:00:00.000Z')

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

let keys = 0
const delta = (repo: string, day: string, metric: ScorecardMetric, hits: number, total: number, sumMs = 0): ScorecardDelta => ({ eventKey: `k${keys++}`, repo, day, metric, hits, total, sumMs })
const event = (repo: string, day: string, metric: ScorecardMetric, number: number, title: string, hits: number, detail?: string): ScorecardDelta => ({ ...delta(repo, day, metric, hits, 1), number, title, ...(detail === undefined ? {} : { detail }) })

async function startHub(seed: ScorecardDelta[], auditEvents: AuditEvent[] = []) {
  const hubStore = openHubStore({ path: ':memory:' })
  for (const d of seed) hubStore.scorecard.add(d)
  for (const e of auditEvents) hubStore.scorecard.putAuditEvent(e)
  const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: createMemoryStateStore(), repos: () => ['acme/app'], log: () => undefined, hubStore, now: () => NOW })
  cleanups.push(() => hub.stop())
  const get = (query: string) => fetch(`${hub.url}/api/scorecard${query}`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  return { get }
}

describe('GET /api/scorecard', () => {
  it('answers the repo\'s day rows for the last 14 UTC days, oldest first', async () => {
    const { get } = await startHub([
      delta('acme/app', '2026-11-24', 'hands-off-merge', 3, 4),
      delta('acme/app', '2026-11-11', 'fix-first-try', 1, 2),
      delta('acme/app', '2026-11-11', 'hands-off-merge', 2, 2),
      delta('acme/app', '2026-11-18', 'hands-off-merge', 1, 1),
      // The 14 days ending 2026-11-24 start on 2026-11-11, so 2026-11-10 is outside.
      delta('acme/app', '2026-11-10', 'hands-off-merge', 9, 9),
      delta('acme/other', '2026-11-24', 'hands-off-merge', 5, 5),
    ])
    const res = await get('?repo=acme/app&days=14')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { rows: Array<{ repo: string; day: string; metric: string; hits: number; total: number; sumMs: number }> }
    expect(body.rows.map((r) => `${r.repo} ${r.day} ${r.metric} ${r.hits}/${r.total}`)).toEqual([
      'acme/app 2026-11-11 fix-first-try 1/2',
      'acme/app 2026-11-11 hands-off-merge 2/2',
      'acme/app 2026-11-18 hands-off-merge 1/1',
      'acme/app 2026-11-24 hands-off-merge 3/4',
    ])
  })

  it('with no repo answers every repo, and days defaults to 14', async () => {
    const { get } = await startHub([
      delta('acme/app', '2026-11-24', 'hands-off-merge', 3, 4),
      delta('acme/other', '2026-11-20', 'answer-time', 0, 2, 2_400_000),
      delta('acme/other', '2026-11-09', 'answer-time', 0, 1, 60_000),
    ])
    const body = (await (await get('')).json()) as { rows: Array<{ repo: string; day: string; sumMs: number }> }
    expect(body.rows.map((r) => `${r.repo} ${r.day}`)).toEqual(['acme/app 2026-11-24', 'acme/other 2026-11-20'])
    expect(body.rows[1]?.sumMs).toBe(2_400_000)
  })

  it('matches the repo name without regard to case', async () => {
    const { get } = await startHub([delta('acme/app', '2026-11-24', 'hands-off-merge', 1, 1)])
    const body = (await (await get('?repo=Acme/App')).json()) as { rows: unknown[] }
    expect(body.rows).toHaveLength(1)
  })

  it('answers 400 for days=91, days=0 and a days that is no number', async () => {
    const { get } = await startHub([])
    expect((await get('?days=91')).status).toBe(400)
    expect((await get('?days=0')).status).toBe(400)
    expect((await get('?days=many')).status).toBe(400)
    expect((await get('?days=90')).status).toBe(200)
  })

  // docketship#4098: the drill-down lists the events behind a day's number.
  it('with events=true also answers each counted event of the repo\'s window, oldest first, with its PR link, and answers rows alone without it', async () => {
    const { get } = await startHub([
      event('acme/app', '2026-11-24', 'fix-first-try', 4053, 'hub launchd job sets MallocSpaceEfficient=1', 0, 'rerun, Fix 2'),
      event('acme/app', '2026-11-24', 'fix-first-try', 4062, 'onboard update hands the service-file rewrite to the new binary', 1, 'Fix 1, green'),
      event('acme/app', '2026-11-18', 'hands-off-merge', 4040, 'a story', 1),
      // Outside the 14 days ending 2026-11-24, and another repo: neither is listed.
      event('acme/app', '2026-11-10', 'hands-off-merge', 4001, 'too old', 1),
      event('acme/other', '2026-11-24', 'hands-off-merge', 77, 'elsewhere', 1),
    ])
    const res = await get('?repo=acme/app&days=14&events=true')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { rows: unknown[]; events: Array<{ day: string; metric: string; number: number | null; title: string | null; detail: string | null; hit: boolean | null; url: string | null }> }
    expect(body.events.map((e) => `${e.day} ${e.metric} #${e.number} ${e.hit}`)).toEqual([
      '2026-11-18 hands-off-merge #4040 true',
      '2026-11-24 fix-first-try #4053 false',
      '2026-11-24 fix-first-try #4062 true',
    ])
    expect(body.events[1]).toMatchObject({ title: 'hub launchd job sets MallocSpaceEfficient=1', detail: 'rerun, Fix 2', url: 'https://github.com/acme/app/pull/4053' })
    const plain = (await (await get('?repo=acme/app&days=14')).json()) as Record<string, unknown>
    expect(Object.keys(plain)).toEqual(['rows'])
  })

  // docketship#409: a launched audit and a skipped launch are events of the drill-down, with the limit that skipped it.
  it('with events=true also answers the repo\'s audit launches and skipped launches, oldest first, each skip naming its limit', async () => {
    const { get } = await startHub([], [
      { repo: 'acme/app', day: '2026-11-23', audit: 'tests-and-ci', kind: 'skipped', limit: 'live-work', threadId: null, detail: 'Launch skipped, the audit has a live thread or an open PR on this repo. Trigger: ci-median 420 s' },
      { repo: 'acme/app', day: '2026-11-24', audit: 'tests-and-ci', kind: 'launched', limit: null, threadId: 'thread-9', detail: 'Launched. Trigger: ci-median 430 s' },
      // Another repo, and a day outside the window: neither is listed.
      { repo: 'acme/other', day: '2026-11-24', audit: 'stale-items', kind: 'launched', limit: null, threadId: 'thread-1', detail: 'x' },
      { repo: 'acme/app', day: '2026-10-01', audit: 'stale-items', kind: 'launched', limit: null, threadId: 'thread-0', detail: 'x' },
    ])
    const res = await get('?repo=acme/app&days=14&events=true')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { auditEvents: AuditEvent[] }
    expect(body.auditEvents.map((e) => `${e.day} ${e.audit} ${e.kind} ${e.limit}`)).toEqual(['2026-11-23 tests-and-ci skipped live-work', '2026-11-24 tests-and-ci launched null'])
    expect(body.auditEvents[0]?.detail).toContain('ci-median 420 s')
    expect(body.auditEvents[1]?.threadId).toBe('thread-9')
  })

  it('answers 400 for events=true with no repo, so a window of events stays one repo\'s', async () => {
    const { get } = await startHub([])
    expect((await get('?events=true')).status).toBe(400)
    expect((await get('?repo=acme/app&events=true')).status).toBe(200)
  })

  it('records the event of a key already counted, so a rerun of the backfill fills the events of days counted before this table existed', async () => {
    const hubStore = openHubStore({ path: ':memory:' })
    const first = event('acme/app', '2026-11-24', 'hands-off-merge', 5, 'five', 1)
    expect(hubStore.scorecard.add({ eventKey: first.eventKey, repo: first.repo, day: first.day, metric: first.metric, hits: 1, total: 1, sumMs: 0 })).toBe(true)
    expect(hubStore.scorecard.events({ sinceDay: '2026-11-11', repo: 'acme/app' })).toEqual([])
    expect(hubStore.scorecard.add(first)).toBe(false)
    expect(hubStore.scorecard.events({ sinceDay: '2026-11-11', repo: 'acme/app' }).map((e) => e.number)).toEqual([5])
    expect(hubStore.scorecard.days().map((d) => d.total)).toEqual([1])
  })

  it('answers 401 without the token', async () => {
    const hubStore = openHubStore({ path: ':memory:' })
    const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: createMemoryStateStore(), repos: () => [], log: () => undefined, hubStore, now: () => NOW })
    cleanups.push(() => hub.stop())
    expect((await fetch(`${hub.url}/api/scorecard`)).status).toBe(401)
  })
})
