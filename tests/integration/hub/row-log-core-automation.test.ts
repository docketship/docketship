// docketship#3915 change 8: the hub wrote no `core` or `automation` row-log entries after the bridges were deleted (#2368), so loops could not be measured. #3921 restored `core`; this file covers `automation`.
// A started hub writes a `core` transition for a row's first derive and for a state change, and an automation record the hub writes becomes an `automation` attempt.
// Both read back through `GET /api/row-log?layers=core,automation`. The store is in memory; no test reaches Redis, `gh` or T3.
import type { Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { createHubApp, readOnlyView } from '../../../packages/hub/src/index.ts'
import { createRowWrites } from '../../../packages/hub/src/row-writes.ts'
import type { AutomationRecord } from '../../../src/core/model.ts'
import type { AutomationWriter } from '../../../packages/hub/src/row-thread-verbs.ts'
import { rowLoggedAutomation } from '../../../packages/hub/src/row-log-automation.ts'
import { readAllSharedRowLog } from '../../../packages/hub/src/rows/shared-row-log.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import { listenHub } from '../../helpers/hub-listen.ts'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
const REPO = 'Acme/App'
const issue: MirrorIssue = {
  number: 7,
  title: 'Story 7',
  state: 'open',
  stateReason: null,
  body: '## Done when\n- [ ] it works\n',
  url: 'https://github.com/acme/app/issues/7',
  updatedAt: '2026-11-04T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }],
  comments: [],
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Body = { entries: Array<{ subject: string; entry: { layer: string; kind: string; entry: Record<string, unknown> } }> }
const rowLog = async (base: string, query: string): Promise<Body['entries']> => {
  const res = await fetch(`${base}/api/row-log?${query}`, { headers: auth })
  expect(res.status).toBe(200)
  return ((await res.json()) as Body).entries
}

describe('the hub writes the core and automation row-log layers (docketship#3915)', () => {
  it('logs a first derive and then a state change as core transitions of the row, readable through GET /api/row-log', async () => {
    const raw = createMemoryStateStore()
    const hubStore = openHubStore({ path: ':memory:' })
    const mirror = createHubMirrorStore(hubStore, () => undefined)
    await mirror.saveIssues(REPO, [issue], [7], [])
    await mirror.savePrs(REPO, [], [], [])
    await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, allowCommands: true, hubStore, incrementalDerive: true })
    cleanups.push(() => hub.stop())
    const subject7 = async () => (await rowLog(hub.url, 'layers=core,automation')).filter((e) => e.subject === 'Acme/App#7' && e.entry.layer === 'core')

    // The story's first derive is a transition from nothing.
    // A derive runs when the rows are read, so each wait reads them.
    const readRows = async (): Promise<void> => void (await fetch(`${hub.url}/api/rows?$limit=10`, { headers: auth }))
    await vi.waitFor(async () => { await readRows(); expect(await subject7()).toHaveLength(1) }, { timeout: 20_000 })

    // The story closes in the mirror; the derive that follows logs the change from the snapshot it logged before.
    await mirror.saveIssues(REPO, [{ ...issue, state: 'closed', stateReason: 'completed' }], [7], [])
    await vi.waitFor(async () => { await readRows(); expect(await subject7()).toHaveLength(2) }, { timeout: 20_000 })

    const core = await subject7()
    expect(core.map((e) => e.entry.kind)).toEqual(['transition', 'transition'])
    expect(core[0]?.entry.entry.before).toBeNull()
    expect(core[1]?.entry.entry.before).toEqual(core[0]?.entry.entry.after)
    expect(core[1]?.entry.entry.after).not.toEqual(core[0]?.entry.entry.after)
  }, 60_000)

  it('logs an automation record the hub writes as an automation attempt on its subject, and a settled pending record by its mark', async () => {
    const store = createMemoryStateStore()
    const writes = createRowWrites({ store, now: () => new Date('2026-11-19T10:00:00.000Z'), warn: () => undefined, host: 'hub-test' })
    const written: string[] = []
    const inner: AutomationWriter = { record: async (id) => void written.push(id), mark: async (id) => void written.push(`mark:${id}`) }
    const writer = rowLoggedAutomation(inner, { writes, subjectOf: (threadId) => (threadId === 'thread-1' ? 'story:Acme/App#7' : undefined) })
    const at = '2026-11-19T10:00:01.000Z'
    // A rule's decision record names the story key itself.
    await writer.record('a', { threadId: 'story:Acme/App#7', rule: 'fix', key: 'abc1234', value: null, at })
    // A thread-keyed record lands on the subject the thread is bound to.
    const stop: AutomationRecord = { threadId: 'thread-1', rule: 'stop-request', key: 'run-1', value: 'example-owner', at, status: 'pending' }
    await writer.record('b', stop)
    await writer.mark('b', 'sent', stop)
    // A thread bound to nothing has no row to log on.
    await writer.record('c', { threadId: 'thread-2', rule: 'settle-row', key: null, value: null, at, status: 'sent' })
    await writes.stop()
    expect(written).toEqual(['a', 'b', 'mark:b', 'c'])

    const app = createHubApp({ token: TOKEN, version: '1', allRowLog: (query) => readAllSharedRowLog(readOnlyView(store), query) })
    const { server, base } = await listenHub(app)
    cleanups.push(async () => {
      await app.teardown()
      await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
    })
    const entries = await rowLog(base, 'layers=core,automation')
    expect(entries.map((e) => [e.subject, e.entry.layer, e.entry.entry.rule, e.entry.entry.outcome, e.entry.entry.detail])).toEqual([
      ['Acme/App#7', 'automation', 'fix', 'sent', 'key abc1234'],
      ['Acme/App#7', 'automation', 'stop-request', 'sent', 'key run-1, value example-owner, status sent'],
    ])
  })
})
