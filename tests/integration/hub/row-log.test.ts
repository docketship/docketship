// #2112: the row log's entries live in the shared state store; the hub serves them at GET /api/rows/{id}/log, as JSON and as the text the page reads.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp, readOnlyView } from '../../../packages/hub/src/index.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createRowLog } from '../../../packages/hub/src/rows/row-log.js'
import { ROW_LOG_CAP, readSharedRowLog } from '../../../packages/hub/src/rows/shared-row-log.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
const SUBJECT = 'acme/widgets#30'
const KEY = `story:${SUBJECT}`
const AT = '2026-11-06T12:00:00.000Z'

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

/** A bridge's row log over the shared `store`, and a hub that reads the store through the read-only view. */
async function setup() {
  const store = createMemoryStateStore()
  const bridgeLog = createRowLog(store, () => AT, 'alpha')
  const shared = bridgeLog
  const app = createHubApp({ token: TOKEN, version: '1', rowLog: (subject) => readSharedRowLog(readOnlyView(store), subject) })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return { store, shared, bridgeLog, base }
}

const attempt = { op: 'start', requestId: 'req-1', actor: 'james' as const, durationMs: 5, outcome: 'accepted' as const, httpStatus: 202 }

describe('hub GET /api/rows/{id}/log', () => {
  it('returns the entries a bridge wrote, equal to what the bridge reads back', async () => {
    const { shared, bridgeLog, base } = await setup()
    bridgeLog.recordAction(SUBJECT, attempt, '2026-11-06T12:00:01.000Z')
    bridgeLog.recordAutomation(`story:${SUBJECT}` as never, { rule: 'fix', outcome: 'sent', detail: 'sent a fix prompt' }, '2026-11-06T12:00:02.000Z')
    await shared.flush()
    const res = await fetch(`${base}/api/rows/${encodeURIComponent(KEY)}/log`, { headers: auth })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { subject: string; entries: Array<{ layer: string; kind: string; entry: Record<string, unknown> }> }
    expect(body.subject).toBe(SUBJECT)
    expect(body.entries.map((e) => `${e.layer} ${e.kind}`)).toEqual(['action attempt', 'automation attempt'])
    expect(body.entries[0]?.entry).toMatchObject({ op: 'start', requestId: 'req-1', outcome: 'accepted' })
    expect(body).toEqual({ subject: SUBJECT, entries: await bridgeLog.read(SUBJECT) })
  })

  it('returns the text form, one line per entry with a trailing newline, equal to the bridge text', async () => {
    const { shared, bridgeLog, base } = await setup()
    bridgeLog.recordAction(SUBJECT, attempt, '2026-11-06T12:00:01.000Z')
    await shared.flush()
    const res = await fetch(`${base}/api/rows/${encodeURIComponent(KEY)}/log?format=text`, { headers: auth })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/)
    expect(await res.text()).toBe(`${await bridgeLog.readText(SUBJECT)}\n`)
    expect(await bridgeLog.readText(SUBJECT)).toBe('2026-11-06T12:00:01.000Z action attempt start accepted')
  })

  it('answers a subject key the way the bridge does, an unknown subject with an empty log, and a missing token with 401', async () => {
    const { shared, bridgeLog, base } = await setup()
    bridgeLog.recordAction(SUBJECT, attempt, AT)
    await shared.flush()
    const byKey = await fetch(`${base}/api/rows/${encodeURIComponent(`story:${SUBJECT}`)}/log`, { headers: auth })
    expect(((await byKey.json()) as { subject: string }).subject).toBe(SUBJECT)
    const none = await fetch(`${base}/api/rows/${encodeURIComponent('story:acme/widgets#99')}/log`, { headers: auth })
    expect(await none.json()).toEqual({ subject: 'acme/widgets#99', entries: [] })
    expect((await fetch(`${base}/api/rows/${encodeURIComponent(KEY)}/log`)).status).toBe(401)
    expect((await fetch(`${base}/api/rows/${encodeURIComponent(KEY)}/log?bogus=1`, { headers: auth })).status).toBe(400)
  })

  it('answers 400 to a log subject that is not a row key, and to a key with bad percent-encoding', async () => {
    const { base } = await setup()
    for (const bad of [SUBJECT, 'acme/widgets', 'nonsense']) {
      const res = await fetch(`${base}/api/rows/${encodeURIComponent(bad)}/log`, { headers: auth })
      expect(res.status, bad).toBe(400)
      expect(((await res.json()) as { name: string }).name).toBe('BadRequest')
    }
    expect((await fetch(`${base}/api/rows/%E0%A4%A/log`, { headers: auth })).status).toBe(400)
  })

  it('accepts every row key shape the hub serves: an env key with @ and /, and a mixed-case repo', async () => {
    const { base } = await setup()
    for (const key of ['env:Example-Org/example-app@develop', 'story:Example-Org/example-app#1161', 'pr:acme/widgets#4', 'hand:thread-1']) {
      const res = await fetch(`${base}/api/rows/${encodeURIComponent(key)}/log`, { headers: auth })
      expect(res.status, key).toBe(200)
    }
  })

  it('keeps the newest ROW_LOG_CAP entries of a layer, as picker.db does', async () => {
    const { shared, bridgeLog } = await setup()
    for (let i = 0; i < ROW_LOG_CAP + 20; i++) bridgeLog.recordAction(SUBJECT, { ...attempt, requestId: `r${i}` }, new Date(Date.parse(AT) + i * 1000).toISOString())
    await shared.flush()
    const entries = await bridgeLog.read(SUBJECT)
    expect(entries).toHaveLength(ROW_LOG_CAP)
    expect(entries.at(-1)?.entry.requestId).toBe(`r${ROW_LOG_CAP + 19}`)
  })

  it('leaves the bridge keys untouched: the hub reads through a view that refuses writes', async () => {
    const { store, shared, bridgeLog } = await setup()
    bridgeLog.recordAction(SUBJECT, attempt, AT)
    await shared.flush()
    expect(() => void readOnlyView(store).append('rowlog:action:x', {})).toThrow(/read-only/)
  })
})
