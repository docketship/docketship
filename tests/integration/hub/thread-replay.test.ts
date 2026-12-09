// docketship#2341 (reqts/thread-replay.md, story 1): GET /api/threads/{id}/replay merges the records docketship already keeps for one thread into one timeline, and writes nothing.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp, createStateThreadStore, readOnlyView } from '../../../packages/hub/src/index.ts'
import type { AutomationRecord, LaunchRecord, LedgerSnapshot } from '../../../src/core/model.ts'
import { createRowLog } from '../../../packages/hub/src/rows/row-log.js'
import { readSharedRowLog } from '../../../packages/hub/src/rows/shared-row-log.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.ts'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
const SUBJECT = 'acme/widgets#30'
const KEY = `story:${SUBJECT}`
const OTHER_KEY = 'story:acme/widgets#31'
const THREAD = 'thread-30'
const OTHER_THREAD = 'thread-31'
const at = (clock: string): string => `2026-11-07T12:${clock}Z`

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const WRITES = ['set', 'delete', 'setIfAbsent', 'putRecords', 'deleteRecords', 'append', 'claimLease', 'renewLease', 'releaseLease', 'claimFenced', 'writeFenced', 'releaseFenced']

/** A store that notes the name of every method called on it. */
const recording = (inner: StateStore): { store: StateStore; calls: string[] } => {
  const calls: string[] = []
  const store = new Proxy(inner, {
    get(target, name, receiver) {
      const member: unknown = Reflect.get(target, name, receiver)
      if (typeof member !== 'function' || typeof name !== 'string') return member
      return (...args: unknown[]) => {
        calls.push(name)
        return (member as (...a: unknown[]) => unknown).apply(target, args)
      }
    },
  })
  return { store, calls }
}

const heldThread = (threadId: string, extra: Record<string, unknown> = {}) => ({
  threadId, title: threadId, projectId: 'p', createdAt: at('00:00.000'), updatedAt: at('00:10.000'), settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null,
  parentThreadId: null, runs: [], messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null, ...extra,
})

const launch = (threadId: string, subjectKey: string, createdAt: string): LaunchRecord => ({
  threadId, subjectKey, kind: 'start', commandId: 'cmd-1', attempts: 1, branch: 'story/30-x', createdAt, attemptedAt: createdAt, sentAt: createdAt, step: 'thread', errorCode: null, errorText: null, dismissedAt: null,
})
const automation = (threadId: string, rule: AutomationRecord['rule'], when: string): AutomationRecord => ({ threadId, rule, key: 'm2', value: null, at: when, messageId: 'm2', status: 'sent', attempts: 1, commandId: 'cmd-2' })

interface Seed {
  ledger?: LedgerSnapshot
  threads?: ReturnType<typeof heldThread>[]
}

/** A hub over a recording store that holds the records of thread-30 (a launch, an automation record, row log entries of its subject and T3 messages and runs) and of thread-31. */
async function setup(seed: Seed = {}) {
  const raw = createMemoryStateStore()
  const bridgeLog = createRowLog(raw, () => at('00:00.000'), 'alpha')
  bridgeLog.recordAction(SUBJECT, { op: 'start', requestId: 'req-1', actor: 'james', durationMs: 5, outcome: 'accepted', httpStatus: 202 }, at('00:01.000'))
  bridgeLog.recordAutomation(KEY as never, { rule: 'nudge', outcome: 'sent', detail: 'sent a nudge' }, at('00:03.000'))
  bridgeLog.recordAction('acme/widgets#31', { op: 'start', requestId: 'req-2', actor: 'james', durationMs: 5, outcome: 'accepted', httpStatus: 202 }, at('00:02.500'))
  await bridgeLog.flush()
  const threads = seed.threads ?? [
    heldThread(THREAD, {
      messages: [
        { id: 'm1', role: 'user', createdAt: at('00:02.000'), text: 'Work story 30\nwith a second line', streaming: false, createdBy: null },
        { id: 'm2', role: 'assistant', createdAt: at('00:05.000'), text: 'GOAL: build it', streaming: false, createdBy: null },
      ],
      runs: [{ status: 'completed', ordinal: 1, requestedAt: at('00:01.500'), runId: 'run-1' }],
    }),
    heldThread(OTHER_THREAD),
  ]
  const ledger: LedgerSnapshot = seed.ledger ?? {
    launches: [launch(THREAD, KEY, at('00:00.500')), launch(OTHER_THREAD, OTHER_KEY, at('00:02.200'))],
    adopted: {},
    snoozes: [],
    automation: [automation(THREAD, 'nudge', at('00:03.500')), automation(OTHER_THREAD, 'nudge', at('00:04.200'))],
  }
  const { store, calls } = recording(raw)
  await createStateThreadStore(store).replace('m1', { bootId: 'b', lastSeq: 1, stale: false, threads })
  calls.length = 0
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    stateStore: store,
    rowLog: (subject) => readSharedRowLog(readOnlyView(store), subject),
    replay: { ledger: () => ledger },
  })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return { base, calls }
}

interface Item {
  at: string
  source: string
  kind: string
  subject: string
  summary: string
  detail?: Record<string, unknown>
}

const replay = async (base: string, threadId: string, query = ''): Promise<{ status: number; body: Item[] }> => {
  const res = await fetch(`${base}/api/threads/${encodeURIComponent(threadId)}/replay${query}`, { headers: auth })
  return { status: res.status, body: (await res.json()) as Item[] }
}

describe('GET /api/threads/{id}/replay', () => {
  it('merges the row log, launch, automation and T3 records of one thread into one list ordered by time', async () => {
    const { base } = await setup()
    const { status, body } = await replay(base, THREAD)
    expect(status).toBe(200)
    expect(body.map((item) => `${item.at} ${item.source} ${item.kind}`)).toEqual([
      `${at('00:00.500')} launch launch.start`,
      `${at('00:01.000')} rowlog action.attempt`,
      `${at('00:01.500')} t3 run.completed`,
      `${at('00:02.000')} t3 message.user`,
      `${at('00:03.000')} rowlog automation.attempt`,
      `${at('00:03.500')} automation rule.nudge`,
      `${at('00:05.000')} t3 message.assistant`,
    ])
  })

  it('leaves out the launch and automation records of another thread', async () => {
    const { base } = await setup()
    const { body } = await replay(base, OTHER_THREAD)
    expect(body.map((item) => `${item.source} ${item.kind}`)).toEqual(['launch launch.start', 'rowlog action.attempt', 'automation rule.nudge'])
  })

  it('gives each item at, source, kind, subject and a one-line summary, and no detail by default', async () => {
    const { base } = await setup()
    const { body } = await replay(base, THREAD)
    for (const item of body) {
      expect(Object.keys(item).sort()).toEqual(['at', 'kind', 'source', 'subject', 'summary'])
      expect(item.summary).not.toMatch(/\n/)
      expect(item.summary).not.toBe('')
    }
    const byKind = Object.fromEntries(body.map((item) => [item.kind, item]))
    expect(byKind['launch.start']).toMatchObject({ subject: KEY, summary: `start launch on step thread for ${KEY}` })
    expect(byKind['rule.nudge']).toMatchObject({ subject: KEY, summary: 'nudge sent (key m2)' })
    expect(byKind['message.user']).toMatchObject({ subject: KEY, summary: 'user: Work story 30 with a second line' })
    expect(byKind['run.completed']).toMatchObject({ subject: KEY, summary: 'run 1 completed' })
    expect(byKind['automation.attempt']).toMatchObject({ source: 'rowlog', subject: KEY, summary: 'nudge sent: sent a nudge' })
  })

  it('adds detail to every item when level=detail is passed', async () => {
    const { base } = await setup()
    const { status, body } = await replay(base, THREAD, '?level=detail')
    expect(status).toBe(200)
    expect(body).toHaveLength(7)
    for (const item of body) expect(item.detail, `${item.source} ${item.kind}`).toBeTypeOf('object')
    const byKind = Object.fromEntries(body.map((item) => [item.kind, item]))
    expect(byKind['launch.start']?.detail).toMatchObject({ threadId: THREAD, subjectKey: KEY, commandId: 'cmd-1', branch: 'story/30-x' })
    expect(byKind['rule.nudge']?.detail).toMatchObject({ rule: 'nudge', key: 'm2', messageId: 'm2', status: 'sent', attempts: 1 })
    expect(byKind['message.assistant']?.detail).toMatchObject({ id: 'm2', role: 'assistant', text: 'GOAL: build it' })
    expect(byKind['run.completed']?.detail).toMatchObject({ ordinal: 1, runId: 'run-1', status: 'completed' })
    expect(byKind['action.attempt']?.detail).toMatchObject({ id: expect.any(Number), layer: 'action', entry: expect.objectContaining({ op: 'start' }) })
  })

  it('answers level=summary like the default and rejects another level with 400', async () => {
    const { base } = await setup()
    expect((await replay(base, THREAD, '?level=summary')).body.every((item) => item.detail === undefined)).toBe(true)
    expect((await replay(base, THREAD, '?level=everything')).status).toBe(400)
  })

  it('returns an empty list with 200 for a held thread that has no records', async () => {
    const { base } = await setup({ ledger: { launches: [], adopted: {}, snoozes: [], automation: [] }, threads: [heldThread('quiet')] })
    const { status, body } = await replay(base, 'quiet')
    expect(status).toBe(200)
    expect(body).toEqual([])
  })

  it('returns 404 for a thread id no agent holds and no record names', async () => {
    const { base } = await setup()
    const res = await fetch(`${base}/api/threads/nobody/replay`, { headers: auth })
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ name: 'NotFound', code: 404 })
  })

  it('replays a thread no agent holds any more from the records that still name it', async () => {
    const { base } = await setup({
      threads: [],
      ledger: { launches: [launch(THREAD, KEY, at('00:00.500'))], adopted: {}, snoozes: [], automation: [] },
    })
    const { status, body } = await replay(base, THREAD)
    expect(status).toBe(200)
    expect(body.map((item) => item.source)).toEqual(['launch', 'rowlog', 'rowlog'])
  })

  it('reads the subject of an adopted thread, so its row log joins the timeline', async () => {
    const { base } = await setup({
      ledger: { launches: [], adopted: { [THREAD]: KEY }, snoozes: [], automation: [] },
      threads: [heldThread(THREAD)],
    })
    const { body } = await replay(base, THREAD)
    expect(body.map((item) => item.source)).toEqual(['rowlog', 'rowlog'])
  })

  it('requires the bearer token', async () => {
    const { base } = await setup()
    expect((await fetch(`${base}/api/threads/${THREAD}/replay`)).status).toBe(401)
  })

  it('writes nothing: a replay with every source populated calls no write method on the store', async () => {
    const { base, calls } = await setup()
    expect((await replay(base, THREAD, '?level=detail')).status).toBe(200)
    expect((await replay(base, 'nobody')).status).toBe(404)
    // The store did serve reads (the thread, the row log), so the recording covers the replay's own reads.
    expect(calls).toContain('readAfter')
    expect(calls.filter((name) => WRITES.includes(name))).toEqual([])
  })
})
