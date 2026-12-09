// docketship#2339 (reqts/thread-replay.md, story 5): a thread's journal exports as markdown and JSONL, a query endpoint filters the journal across threads, and three verbs start a T3 thread
// whose brief carries an export. Every case goes through HTTP on a started hub with an in-memory store, a temp archive directory and fake agents on the real WebSocket agent link.
// No test reaches Redis, `gh` or T3.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GLOBAL_STREAM, JournalEventSchema, threadStream } from '../../../packages/hub/src/journal.ts'
import { rig, stopRigs, type Rig } from '../../helpers/hub-rig.js'

const dirs: string[] = []
afterEach(async () => {
  await stopRigs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const AUTH = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }
const SUBJECT = 'story:acme/app#7'

let counter = 0
const event = (over: Record<string, unknown> = {}) => {
  counter += 1
  const n = String(counter).padStart(2, '0')
  return { eventId: `e${n}`, causeId: `c${n}`, threadId: 'thr-a', subject: SUBJECT, kind: 'rule.nudge', source: 'automation', at: `2026-11-06T10:00:${n}.000Z`, durationMs: 10, inputs: { waitingOn: 'checks' }, output: { send: 'nudge' }, outcome: 'sent', ...over }
}

/** Writes events where the hub's journal reads them: the thread's stream and the global stream, under the hub's `hub:` key prefix. */
const seed = async (r: Rig, events: Array<ReturnType<typeof event>>): Promise<void> => {
  for (const e of events) {
    await r.raw.append(`hub:${threadStream(e.threadId)}`, e, 100)
    await r.raw.append(`hub:${GLOBAL_STREAM}`, e, 1000)
  }
}

const start = async (over: { allowCommands?: boolean } = {}): Promise<Rig> => {
  counter = 0
  const dir = mkdtempSync(join(tmpdir(), 'export-test-'))
  dirs.push(dir)
  return rig({ hubOver: { journalDir: dir }, ...over })
}

const get = (r: Rig, path: string): Promise<Response> => fetch(`${r.hub.url}${path}`, { headers: AUTH })
const post = (r: Rig, path: string, body: unknown = {}): Promise<Response> => fetch(`${r.hub.url}${path}`, { method: 'POST', headers: AUTH, body: JSON.stringify(body) })
const launches = (r: Rig) => r.machines.beta?.launches ?? []

/** A thread with a slow, failed, repeated nudge and a thread with one quick success. */
const seedTwoThreads = async (r: Rig): Promise<void> => {
  await seed(r, [
    event({ threadId: 'thr-a', kind: 'rule.nudge', outcome: 'failed', durationMs: 900 }),
    event({ threadId: 'thr-a', kind: 'rule.nudge', outcome: 'failed', durationMs: 800 }),
    event({ threadId: 'thr-a', kind: 'delivery.nudge', source: 'delivery', outcome: 'lost', durationMs: 50 }),
    event({ threadId: 'thr-b', subject: 'story:acme/app#8', kind: 'rule.nudge', outcome: 'sent', durationMs: 20 }),
    event({ threadId: 'thr-b', subject: 'story:acme/app#8', kind: 'rule.settle', outcome: 'sent', durationMs: 5 }),
  ])
}

describe('GET /api/threads/{id}/replay/export', () => {
  it('answers the thread timeline as compact markdown, oldest step first, as text', async () => {
    const r = await start()
    await seedTwoThreads(r)
    const res = await get(r, '/api/threads/thr-a/replay/export')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/text\/plain/)
    const text = await res.text()
    expect(text).toContain('# Thread thr-a')
    expect(text).toContain(SUBJECT)
    const lines = text.split('\n').filter((line) => line.startsWith('- '))
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('rule.nudge')
    expect(lines[0]).toContain('failed')
    expect(lines[0]).toContain('900ms')
    expect(lines[2]).toContain('delivery.nudge')
    expect(text).not.toContain('thr-b')
  })

  it('answers format=jsonl as one journal event per line', async () => {
    const r = await start()
    await seedTwoThreads(r)
    const res = await get(r, '/api/threads/thr-a/replay/export?format=jsonl')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/text\/plain/)
    const lines = (await res.text()).split('\n').filter((line) => line !== '')
    expect(lines).toHaveLength(3)
    const events = lines.map((line) => JournalEventSchema.parse(JSON.parse(line)))
    expect(events.map((e) => e.kind)).toEqual(['rule.nudge', 'rule.nudge', 'delivery.nudge'])
    expect(events.every((e) => e.threadId === 'thr-a')).toBe(true)
  })

  it('names the repeated steps of the thread in the markdown', async () => {
    const r = await start()
    await seedTwoThreads(r)
    expect(await (await get(r, '/api/threads/thr-a/replay/export')).text()).toContain('rule.nudge x2')
  })

  it('answers 404 for a thread with no journal events, and 400 for an unknown format', async () => {
    const r = await start()
    await seedTwoThreads(r)
    expect((await get(r, '/api/threads/thr-none/replay/export')).status).toBe(404)
    expect((await get(r, '/api/threads/thr-a/replay/export?format=xml')).status).toBe(400)
  })

  it('requires the bearer token', async () => {
    const r = await start()
    expect((await fetch(`${r.hub.url}/api/threads/thr-a/replay/export`)).status).toBe(401)
  })
})

describe('GET /api/journal (the cross-thread query)', () => {
  it('without a filter answers every event with the thread count', async () => {
    const r = await start()
    await seedTwoThreads(r)
    const body = (await (await get(r, '/api/journal')).json()) as { total: number; threads: number; events: Array<{ eventId: string }> }
    expect(body.total).toBe(5)
    expect(body.threads).toBe(2)
    expect(body.events).toHaveLength(5)
  })

  it('rule keeps the events of that rule and its deliveries', async () => {
    const r = await start()
    await seedTwoThreads(r)
    const body = (await (await get(r, '/api/journal?rule=nudge')).json()) as { events: Array<{ kind: string }> }
    expect(body.events.map((e) => e.kind).sort()).toEqual(['delivery.nudge', 'rule.nudge', 'rule.nudge', 'rule.nudge'])
  })

  it('outcome keeps the events with that outcome', async () => {
    const r = await start()
    await seedTwoThreads(r)
    const body = (await (await get(r, '/api/journal?outcome=failed')).json()) as { events: Array<{ outcome: string }> }
    expect(body.events).toHaveLength(2)
    expect(body.events.every((e) => e.outcome === 'failed')).toBe(true)
  })

  it('minDurationMs keeps the events at least that slow', async () => {
    const r = await start()
    await seedTwoThreads(r)
    const body = (await (await get(r, '/api/journal?minDurationMs=800')).json()) as { events: Array<{ durationMs: number }> }
    expect(body.events.map((e) => e.durationMs).sort()).toEqual([800, 900])
  })

  it('minLoops keeps the threads where the matched rule repeated at least that many times', async () => {
    const r = await start()
    await seedTwoThreads(r)
    const body = (await (await get(r, '/api/journal?rule=nudge&minLoops=2')).json()) as { threads: number; events: Array<{ threadId: string }> }
    expect(body.threads).toBe(1)
    expect(new Set(body.events.map((e) => e.threadId))).toEqual(new Set(['thr-a']))
  })

  it('since and until bound the events by time', async () => {
    const r = await start()
    await seedTwoThreads(r)
    const body = (await (await get(r, '/api/journal?since=2026-11-06T10:00:02.000Z&until=2026-11-06T10:00:03.000Z')).json()) as { events: Array<{ eventId: string }> }
    expect(body.events.map((e) => e.eventId)).toEqual(['e02', 'e03'])
  })

  it('exports the filtered set as markdown and as JSONL, grouped by thread', async () => {
    const r = await start()
    await seedTwoThreads(r)
    const markdown = await (await get(r, '/api/journal?rule=nudge&format=markdown')).text()
    expect(markdown).toContain('# Journal export')
    expect(markdown).toContain('## Thread thr-a')
    expect(markdown).toContain('## Thread thr-b')
    expect(markdown).not.toContain('rule.settle')
    const jsonl = (await (await get(r, '/api/journal?rule=nudge&format=jsonl')).text()).split('\n').filter((line) => line !== '')
    expect(jsonl).toHaveLength(4)
    for (const line of jsonl) JournalEventSchema.parse(JSON.parse(line))
  })

  it('limit keeps the newest events and total still counts every match', async () => {
    const r = await start()
    await seedTwoThreads(r)
    const body = (await (await get(r, '/api/journal?limit=2')).json()) as { total: number; events: Array<{ eventId: string }> }
    expect(body.total).toBe(5)
    expect(body.events.map((e) => e.eventId)).toEqual(['e04', 'e05'])
  })

  it('answers 400 for an unknown filter key and for a number that is not one', async () => {
    const r = await start()
    expect((await get(r, '/api/journal?colour=red')).status).toBe(400)
    expect((await get(r, '/api/journal?minDurationMs=slow')).status).toBe(400)
  })
})

describe('Review with AI: POST /api/threads/{id}:review-with-ai', () => {
  it('starts one thread whose brief carries the thread export and the review prompt', async () => {
    const r = await start()
    await seedTwoThreads(r)
    const res = await post(r, '/api/threads/thr-a:review-with-ai')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { threadId: string; events: number }
    expect(body.threadId).toMatch(/\S/)
    expect(body.events).toBe(3)
    expect(launches(r)).toHaveLength(1)
    const sent = launches(r)[0]
    expect(sent?.brief).toContain('# Thread thr-a')
    expect(sent?.brief).toContain('rule.nudge')
    expect(sent?.brief).not.toContain('thr-b')
    for (const ask of ['what happened', 'where it went wrong', 'what to change']) expect(sent?.brief?.toLowerCase()).toContain(ask)
    expect(sent?.worktree?.prepare).toMatchObject({ repo: 'docketship/docketship', branchPrefix: 'review' })
  })

  it('answers 404 for a thread with no journal events and starts nothing', async () => {
    const r = await start()
    await seedTwoThreads(r)
    expect((await post(r, '/api/threads/thr-none:review-with-ai')).status).toBe(404)
    expect(launches(r)).toEqual([])
  })

  it('answers 403 on a read-only hub and starts nothing', async () => {
    const r = await start({ allowCommands: false })
    await seedTwoThreads(r)
    expect((await post(r, '/api/threads/thr-a:review-with-ai')).status).toBe(403)
    expect(launches(r)).toEqual([])
  })
})

describe('Review all of this kind: POST /api/journal:review', () => {
  it('starts one thread whose brief carries the filtered export of every matching thread', async () => {
    const r = await start()
    await seedTwoThreads(r)
    const res = await post(r, '/api/journal:review', { rule: 'nudge' })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { events: number }).events).toBe(4)
    expect(launches(r)).toHaveLength(1)
    const brief = launches(r)[0]?.brief ?? ''
    expect(brief).toContain('## Thread thr-a')
    expect(brief).toContain('## Thread thr-b')
    expect(brief).not.toContain('rule.settle')
    expect(brief).toContain('rule=nudge')
    for (const ask of ['what happened', 'where it went wrong', 'what to change']) expect(brief.toLowerCase()).toContain(ask)
  })

  it('answers 404 when the filter matches nothing and starts nothing', async () => {
    const r = await start()
    await seedTwoThreads(r)
    expect((await post(r, '/api/journal:review', { outcome: 'nonesuch' })).status).toBe(404)
    expect(launches(r)).toEqual([])
  })

  it('answers 400 for an unknown filter key', async () => {
    const r = await start()
    expect((await post(r, '/api/journal:review', { colour: 'red' })).status).toBe(400)
  })
})

describe('Suggest improvement: POST /api/threads/{id}:suggest-improvement', () => {
  it('starts one thread whose brief asks for a change to the rule or brief behind the worst steps, and tells it not to apply the change', async () => {
    const r = await start()
    await seedTwoThreads(r)
    const res = await post(r, '/api/threads/thr-a:suggest-improvement')
    expect(res.status).toBe(200)
    expect(launches(r)).toHaveLength(1)
    const brief = launches(r)[0]?.brief ?? ''
    expect(brief).toContain('# Thread thr-a')
    expect(brief.toLowerCase()).toContain('worst steps')
    expect(brief.toLowerCase()).toContain('rule or brief')
    expect(brief.toLowerCase()).toContain('do not apply');
  })
})
