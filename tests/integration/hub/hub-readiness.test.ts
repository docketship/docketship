// docketship#133: the hub runs the readiness check list once an hour and serves the newest results at `GET /api/system/readiness`.
// No test touches `gh`, T3 or a timer: the run and the loop are injected.
import { afterEach, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { READINESS_IDS, type ReadinessReport } from '../../../src/readiness/checks.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
const HOUR_MS = 3_600_000

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const report = (checkedAt: string, status: 'ok' | 'fail'): ReadinessReport => ({
  checkedAt,
  results: Object.fromEntries(READINESS_IDS.map((id) => [id, id === 'store' ? { status, summary: `store ${status}`, fix: status === 'fail' ? 'restart the hub' : null } : { status: 'n/a' as const, summary: 'no probe', fix: null }])) as ReadinessReport['results'],
})

async function rig(readiness?: { run(): Promise<ReadinessReport> }) {
  const loops: Array<{ run: () => unknown; periodMs: number; stopped: boolean }> = []
  const state = createMemoryStateStore()
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    github: createHubGithub({ store: state, repos: [] }),
    link: createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' }),
    allowCommands: false,
    ...(readiness === undefined ? {} : { readiness: { ...readiness, loop: (run: () => unknown, periodMs: number) => { const entry = { run, periodMs, stopped: false }; loops.push(entry); return () => { entry.stopped = true } } } }),
  })
  const { server, base } = await listenHub(app)
  let torn = false
  const teardown = async (): Promise<void> => {
    if (!torn) await app.teardown()
    torn = true
  }
  cleanups.push(async () => {
    await teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  return { base, loops, teardown, get: (path: string) => fetch(`${base}${path}`, { headers: auth }) }
}

describe('GET /api/system/readiness', () => {
  it('serves the results of the first run, keyed by every id in READINESS_IDS', async () => {
    const r = await rig({ run: async () => report('2026-12-13T10:00:00.000Z', 'ok') })
    const res = await r.get('/api/system/readiness')
    expect(res.status).toBe(200)
    const body = (await res.json()) as ReadinessReport
    expect(body.checkedAt).toBe('2026-12-13T10:00:00.000Z')
    expect(Object.keys(body.results)).toEqual([...READINESS_IDS])
    expect(body.results.store).toMatchObject({ status: 'ok' })
  })

  it('arms one loop every hour, and serves the newest run after the loop fires', async () => {
    const reports = [report('2026-12-13T10:00:00.000Z', 'ok'), report('2026-12-13T11:00:00.000Z', 'fail')]
    let runs = 0
    const r = await rig({ run: async () => reports[Math.min(runs++, reports.length - 1)]! })
    expect(r.loops).toHaveLength(1)
    expect(r.loops[0]?.periodMs).toBe(HOUR_MS)
    expect(((await (await r.get('/api/system/readiness')).json()) as ReadinessReport).checkedAt).toBe('2026-12-13T10:00:00.000Z')
    await r.loops[0]!.run()
    const second = (await (await r.get('/api/system/readiness')).json()) as ReadinessReport
    expect(second.checkedAt).toBe('2026-12-13T11:00:00.000Z')
    expect(second.results.store).toMatchObject({ status: 'fail', fix: 'restart the hub' })
    expect(runs).toBe(2)
  })

  it('stops the loop when the hub shuts down', async () => {
    const r = await rig({ run: async () => report('2026-12-13T10:00:00.000Z', 'ok') })
    expect(r.loops[0]?.stopped).toBe(false)
    await r.teardown()
    expect(r.loops[0]?.stopped).toBe(true)
  })

  it('answers a failed run as a readiness failure, not a crash: a run that throws serves one failed check per id', async () => {
    const r = await rig({ run: async () => { throw new Error('probe exploded') } })
    const res = await r.get('/api/system/readiness')
    expect(res.status).toBe(200)
    const body = (await res.json()) as ReadinessReport
    expect(Object.values(body.results).every((result) => result.status === 'fail' && result.summary.includes('probe exploded'))).toBe(true)
  })

  it('answers 404 on a hub with no readiness run', async () => {
    const r = await rig()
    expect((await r.get('/api/system/readiness')).status).toBe(404)
  })
})
