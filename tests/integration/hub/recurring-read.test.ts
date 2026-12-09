// docketship#4092 (reqts/policy-guards.md, "The picker shows ... recurring entries"): `GET /api/recurring?repo=` lists a repo file's `recurring:` entries, each with its next due instant (UTC) and
// the result of the newest due instant the hub recorded. The records in these tests are the `recurring` automation records docketship#4090's service writes.
import type { Server } from 'node:http'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createHubApp, createHubGithub } from '../../../packages/hub/src/index.ts'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import type { AutomationRecord } from '../../../src/core/model.js'
import type { RecurringEntry } from '../../../src/core/recurring.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { auth as hubAuth, REPO, rig, stopRigs } from '../../helpers/hub-rig.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
/** Sunday. The next Monday 09:00 UTC is the 30th; the next 1st of a month 09:00 UTC is the 1st of December. */
const NOW = new Date('2026-11-29T12:00:00.000Z')
const entry = (id: string, cron: string): RecurringEntry => ({ id, cron, title: `Title of ${id}`, labels: [], body: '## Done when\n- test: x\n' })
const ENTRIES = [entry('dep-audit', '0 9 * * 1'), entry('docs-sweep', '0 9 1 * *'), entry('log-trim', '30 2 * * *'), entry('new-one', '0 0 * * 3')]
const record = (id: string, dueAt: string, detail: object, rule: AutomationRecord['rule'] = 'recurring'): AutomationRecord => ({ threadId: `recurring:acme/app:${id}`, rule, key: dueAt, value: JSON.stringify(detail), at: dueAt })
const RECORDS: AutomationRecord[] = [
  record('dep-audit', '2026-11-23T09:00:00.000Z', { kind: 'filed', issue: 4070 }),
  record('dep-audit', '2026-11-16T09:00:00.000Z', { kind: 'filed', issue: 4001 }),
  record('docs-sweep', '2026-11-01T09:00:00.000Z', { kind: 'skipped-open-duplicate', open: 4012 }),
  record('log-trim', '2026-11-29T02:30:00.000Z', { kind: 'skipped', error: 'gh: HTTP 502' }),
]

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

async function hub(records: readonly AutomationRecord[] = RECORDS): Promise<(path: string) => Promise<Response>> {
  const app = createHubApp({
    token: TOKEN, version: '1', github: createHubGithub({ store: createMemoryStateStore(), repos: ['acme/app'] }),
    rows: { now: () => NOW },
    recurring: {
      entriesOf: (repo) => (repo.toLowerCase() === 'acme/app' ? ENTRIES : []),
      recordsOf: (subject) => records.filter((r) => r.threadId === subject),
    },
  })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return (path) => fetch(`${base}${path}`, { headers: auth })
}

describe('GET /api/recurring', () => {
  it('lists each entry with its cron, title, next due instant and newest result', async () => {
    const get = await hub()
    const res = await get('/api/recurring?repo=Acme/App')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      repo: 'Acme/App',
      entries: [
        { id: 'dep-audit', cron: '0 9 * * 1', title: 'Title of dep-audit', nextDue: '2026-11-30T09:00:00.000Z', last: { kind: 'filed', dueAt: '2026-11-23T09:00:00.000Z', issue: 4070 } },
        { id: 'docs-sweep', cron: '0 9 1 * *', title: 'Title of docs-sweep', nextDue: '2026-12-01T09:00:00.000Z', last: { kind: 'skipped-open-duplicate', dueAt: '2026-11-01T09:00:00.000Z', issue: 4012 } },
        { id: 'log-trim', cron: '30 2 * * *', title: 'Title of log-trim', nextDue: '2026-11-30T02:30:00.000Z', last: { kind: 'skipped', dueAt: '2026-11-29T02:30:00.000Z', error: 'gh: HTTP 502' } },
        { id: 'new-one', cron: '0 0 * * 3', title: 'Title of new-one', nextDue: '2026-12-02T00:00:00.000Z', last: null },
      ],
    })
  })

  it('reads a record it cannot parse, or one another rule wrote, as no result', async () => {
    const get = await hub([
      { threadId: 'recurring:acme/app:dep-audit', rule: 'recurring', key: '2026-11-23T09:00:00.000Z', value: 'not json', at: '2026-11-23T09:00:00.000Z' },
      record('docs-sweep', '2026-11-01T09:00:00.000Z', { kind: 'filed', issue: 1 }, 'settle-on-done'),
    ])
    const body = (await (await get('/api/recurring?repo=acme/app')).json()) as { entries: Array<{ id: string; last: unknown }> }
    expect(body.entries.map((e) => e.last)).toEqual([null, null, null, null])
  })

  it('answers no entries for a repo whose file lists none', async () => {
    const get = await hub()
    expect(await (await get('/api/recurring?repo=acme/lib')).json()).toEqual({ repo: 'acme/lib', entries: [] })
  })

  it('refuses a request that names no repo', async () => {
    const get = await hub()
    expect((await get('/api/recurring')).status).toBe(400)
  })
})

describe('GET /api/recurring on a started hub', () => {
  afterEach(stopRigs)

  it('lists the entries of the repo file the hub holds', async () => {
    const raw = createMemoryStateStore()
    const file = { policy: { recurring: [entry('dep-audit', '0 9 * * 1')] }, etag: 'f1', checkedAt: Date.parse('2026-11-06T11:00:00.000Z') }
    await withKeyPrefix(raw, 'hub:').putRecords(`gh:${REPO}:meta`, { file })
    const r = await rig({ store: raw })
    const res = await fetch(`${r.hub.url}/api/recurring?repo=${REPO}`, { headers: hubAuth })
    expect(res.status).toBe(200)
    // The rig's clock reads Friday 2026-11-06.
    expect(await res.json()).toEqual({ repo: REPO, entries: [{ id: 'dep-audit', cron: '0 9 * * 1', title: 'Title of dep-audit', nextDue: '2026-11-09T09:00:00.000Z', last: null }] })
  })
})
