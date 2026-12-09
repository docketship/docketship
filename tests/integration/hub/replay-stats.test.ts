// docketship#2340 (reqts/thread-replay.md, story 6): `GET /api/replay/stats?since=<ISO>` reads the hub's event journal and answers, per journal kind (rule, delivery, launch, ...), the count,
// median and p90 duration, failure rate, loop rate and the thread ids behind each figure. The hub here runs over a memory store and a temp archive; nothing starts T3, GitHub or a bridge.
import { mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/app.ts'
import { createJournal, createNodeJournalFiles, type JournalEventInput } from '../../../packages/hub/src/journal.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const servers: Server[] = []
const dirs: string[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const event = (over: Partial<JournalEventInput> = {}): JournalEventInput => ({
  threadId: 't1',
  subject: 'o/r#1',
  kind: 'rule.nudge',
  source: 'automation',
  at: '2026-11-07T10:00:00.000Z',
  durationMs: 100,
  inputs: {},
  output: {},
  outcome: 'sent',
  ...over,
})

interface StatRow {
  kind: string
  step: string
  name: string
  count: number
  medianMs: number
  p90Ms: number
  failureRate: number
  refusedRate: number
  loopRate: number | null
  threadIds: string[]
  failedThreadIds: string[]
  refusedThreadIds: string[]
  loopThreadIds: string[]
  subjects: Record<string, string>
  recentFailures: { at: string; threadId: string; subject: string; outcome: string; message: string | null }[]
}

const hub = async (events: JournalEventInput[]): Promise<string> => {
  const archive = mkdtempSync(join(tmpdir(), 'replay-stats-test-'))
  dirs.push(archive)
  let n = 0
  const journal = createJournal({ store: createMemoryStateStore(), files: createNodeJournalFiles(archive), now: () => new Date('2026-11-07T12:00:00.000Z'), newId: () => `id-${++n}` })
  for (const input of events) await journal.append(input)
  const { server, base } = await listenHub(createHubApp({ token: TOKEN, version: '9.9.9', journal }))
  servers.push(server)
  return base
}

const get = async (base: string, query = ''): Promise<{ status: number; body: { since: string | null; rows: StatRow[] } }> => {
  const res = await fetch(`${base}/api/replay/stats${query}`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  return { status: res.status, body: (await res.json()) as { since: string | null; rows: StatRow[] } }
}

const row = (rows: StatRow[], kind: string): StatRow => {
  const found = rows.find((r) => r.kind === kind)
  if (found === undefined) throw new Error(`no row for ${kind} in ${rows.map((r) => r.kind).join(', ')}`)
  return found
}

describe('GET /api/replay/stats (docketship#2340)', () => {
  it('names each thread by the subject its events carry', async () => {
    const base = await hub([event({ threadId: 't1', subject: 'o/r#12' }), event({ threadId: 't2', subject: 't2' })])
    expect(row((await get(base)).body.rows, 'rule.nudge').subjects).toEqual({ t1: 'o/r#12' })
  })

  it('lists the five most recent failures with time, thread, subject and the error text, newest first', async () => {
    const events = Array.from({ length: 7 }, (_, i) => event({ kind: 'delivery.message', source: 'delivery', threadId: `t${i}`, subject: `o/r#${i}`, outcome: 'failed', at: `2026-11-07T10:0${i}:00.000Z`, output: i === 6 ? { reason: 'no live run' } : { error: `boom ${i}` } }))
    const failures = row((await get(await hub([...events, event({ kind: 'delivery.message', source: 'delivery', outcome: 'sent' })]))).body.rows, 'delivery.message').recentFailures
    expect(failures.map((f) => f.threadId)).toEqual(['t6', 't5', 't4', 't3', 't2'])
    expect(failures[0]).toEqual({ at: '2026-11-07T10:06:00.000Z', threadId: 't6', subject: 'o/r#6', outcome: 'failed', message: 'no live run' })
    expect(failures[1]!.message).toBe('boom 5')
  })

  it('gives a failure with no error or reason a null message', async () => {
    const base = await hub([event({ outcome: 'failed' })])
    expect(row((await get(base)).body.rows, 'rule.nudge').recentFailures.map((f) => f.message)).toEqual([null])
  })

  it('answers 401 without the bearer token', async () => {
    const base = await hub([])
    expect((await fetch(`${base}/api/replay/stats`)).status).toBe(401)
  })

  it('answers an empty row list for an empty journal', async () => {
    const { status, body } = await get(await hub([]))
    expect(status).toBe(200)
    expect(body.rows).toEqual([])
  })

  it('gives count, median, p90 and the thread ids for one kind', async () => {
    const durations = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]
    const base = await hub(durations.map((durationMs, i) => event({ threadId: `t${i % 2}`, durationMs, at: `2026-11-07T10:0${i}:00.000Z` })))
    const nudge = row((await get(base)).body.rows, 'rule.nudge')
    expect(nudge).toMatchObject({ step: 'rule', name: 'nudge', count: 10, medianMs: 55, p90Ms: 90, failureRate: 0 })
    expect(nudge.threadIds).toEqual(['t0', 't1'])
  })

  it('counts a failure when the outcome is failed, lost or dropped, and names the threads', async () => {
    const outcomes = ['sent', 'failed', 'lost', 'dropped', 'sent', 'sent', 'sent', 'sent']
    const base = await hub(outcomes.map((outcome, i) => event({ kind: 'delivery.message', source: 'delivery', threadId: `t${i}`, outcome })))
    const delivery = row((await get(base)).body.rows, 'delivery.message')
    expect(delivery.failureRate).toBe(3 / 8)
    expect(delivery.failedThreadIds).toEqual(['t1', 't2', 't3'])
  })

  it('keeps refusals out of failureRate and reports them as refusedRate (docketship#4255)', async () => {
    const base = await hub([
      ...['r1', 'r2', 'r3'].map((threadId) => event({ kind: 'launch.thread-on-this', source: 'action', threadId, outcome: 'refused' })),
      event({ kind: 'launch.thread-on-this', source: 'action', threadId: 's1', outcome: 'sent' }),
    ])
    const launch = row((await get(base)).body.rows, 'launch.thread-on-this')
    expect(launch.failureRate).toBe(0)
    expect(launch.refusedRate).toBe(0.75)
    expect(launch.failedThreadIds).toEqual([])
    expect(launch.refusedThreadIds).toEqual(['r1', 'r2', 'r3'])
  })

  it('splits failed, lost, dropped and rolled_back (failureRate) from refused (refusedRate) in one row (docketship#4255)', async () => {
    const outcomes = ['failed', 'lost', 'dropped', 'rolled_back', 'refused', 'sent']
    const base = await hub(outcomes.map((outcome, i) => event({ kind: 'delivery.message', source: 'delivery', threadId: `t${i}`, outcome })))
    const delivery = row((await get(base)).body.rows, 'delivery.message')
    expect(delivery.failureRate).toBe(4 / 6)
    expect(delivery.refusedRate).toBe(1 / 6)
    expect(delivery.failedThreadIds).toEqual(['t0', 't1', 't2', 't3'])
    expect(delivery.refusedThreadIds).toEqual(['t4'])
  })

  it('counts a loop as the same kind firing more than twice on one thread', async () => {
    const base = await hub([
      ...[1, 2, 3].map((i) => event({ threadId: 'looping', at: `2026-11-07T10:0${i}:00.000Z` })),
      ...[1, 2].map((i) => event({ threadId: 'twice', at: `2026-11-07T10:0${i}:00.000Z` })),
      event({ threadId: 'once' }),
    ])
    const nudge = row((await get(base)).body.rows, 'rule.nudge')
    expect(nudge.loopThreadIds).toEqual(['looping'])
    expect(nudge.loopRate).toBe(1 / 3)
  })

  it('leaves loopRate null for steps whose repeats are normal traffic', async () => {
    const base = await hub([1, 2, 3, 4].map((i) => event({ kind: 't3.message', source: 'agent', outcome: 'received', at: `2026-11-07T10:0${i}:00.000Z` })))
    const message = row((await get(base)).body.rows, 't3.message')
    expect(message.loopRate).toBeNull()
    expect(message.loopThreadIds).toEqual([])
  })

  it('sorts rows by failure rate, worst first, then by count', async () => {
    const base = await hub([
      event({ kind: 'rule.a', outcome: 'sent' }),
      event({ kind: 'rule.b', outcome: 'failed', threadId: 'x' }),
      event({ kind: 'rule.b', outcome: 'sent', threadId: 'y' }),
      event({ kind: 'rule.c', outcome: 'failed', threadId: 'z' }),
    ])
    expect((await get(base)).body.rows.map((r) => r.kind)).toEqual(['rule.c', 'rule.b', 'rule.a'])
  })

  it('counts only events at or after `since`, and echoes it', async () => {
    const base = await hub([
      event({ threadId: 'old', at: '2026-11-05T10:00:00.000Z' }),
      event({ threadId: 'new', at: '2026-11-07T10:00:00.000Z' }),
    ])
    const { body } = await get(base, `?since=${encodeURIComponent('2026-11-06T00:00:00.000Z')}`)
    expect(body.since).toBe('2026-11-06T00:00:00.000Z')
    const nudge = row(body.rows, 'rule.nudge')
    expect(nudge.count).toBe(1)
    expect(nudge.threadIds).toEqual(['new'])
  })

  it('answers 400 for a since that is not an ISO instant and for an unknown query key', async () => {
    const base = await hub([])
    expect((await get(base, '?since=yesterday')).status).toBe(400)
    expect((await get(base, '?bogus=1')).status).toBe(400)
  })

  it('answers 503 on a hub with no journal', async () => {
    const { server, base } = await listenHub(createHubApp({ token: TOKEN, version: '9.9.9' }))
    servers.push(server)
    expect((await get(base)).status).toBe(503)
  })
})
