// docketship#5579: with a hub store, the hub writes every issue, PR, agent-reported thread and ledger record to SQLite and nowhere else. The state store keeps the machine state, the
// mirror's meta and change log, and every other record set, but its issue, PR, thread and ledger sets stay empty. Webhooks arrive through a fake relay source, threads over a real
// agent-link WebSocket, and the ledger record through the hub's own dismiss verb. The store is a real in-memory SQLite database. No test spawns `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.ts'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.ts'
import type { DeliverySink, DeliverySource } from '../../../src/producer/runtime/deliveries.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import { linkThread } from '../../helpers/link-threads.ts'

const TOKEN = 'test-token'
const REPO = 'Acme/App'
const KEY7 = 'story:Acme/App#7'
const LAUNCH = { threadId: 'thr-failed', subjectKey: KEY7, kind: 'start', createdAt: '2026-11-05T10:00:00.000Z', attempts: 1, attemptedAt: '2026-11-05T10:00:00.000Z', errorCode: 't3-rejected', errorText: 'T3 said no', dismissedAt: null, owner: 'beta' }

const issue: MirrorIssue = {
  number: 7,
  title: 'Story 7',
  state: 'open',
  stateReason: null,
  body: '## Done when\n- [ ] it works\n',
  url: 'https://github.com/acme/app/issues/7',
  updatedAt: '2026-11-04T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }],
  comments: [],
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const until = async <T>(read: () => Promise<T> | T, done: (value: T) => boolean): Promise<T> => {
  const deadline = Date.now() + 5000
  for (;;) {
    const value = await read()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`condition not met; last value ${JSON.stringify(value).slice(0, 400)}`)
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

describe('the hub store is the only writer of issues, PRs, threads and ledger records', () => {
  it('reads a webhook issue, a webhook PR, an agent thread and a ledger record back from SQLite while the state store holds none', async () => {
    const raw = createMemoryStateStore()
    const hubStore = openHubStore({ path: ':memory:' })
    // The seed: the issue the webhook below changes, a repo meta, and the launch record the dismiss verb changes.
    hubStore.upsert('issues', [{ repo: 'acme/app', number: 7, data: issue, edges: [] }])
    await createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') }).saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    hubStore.upsert('ledger', [{ id: `launch:${KEY7}`, threadId: LAUNCH.threadId, subject: KEY7, rule: 'launch', status: 'failed', data: LAUNCH, edges: [] }])
    let sink: DeliverySink | undefined
    const source: DeliverySource = {
      connect: (s) => {
        sink = s
        s.connected([REPO])
        return () => undefined
      },
    }
    const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, allowCommands: true, hubStore, source })
    cleanups.push(() => hub.stop())

    // A webhook issue: the label change lands in SQLite.
    sink?.delivery({
      id: 'd-issue',
      repo: REPO,
      event: 'issues',
      updatedAt: '2026-11-13T09:00:00Z',
      state: { action: 'labeled', issue: { number: 7, title: 'Story 7', state: 'open', state_reason: null, body: issue.body, html_url: issue.url, updated_at: '2026-11-13T09:00:00Z', created_at: issue.createdAt, closed_at: null, labels: [{ name: 'story' }, { name: 'approved' }] }, label: { name: 'approved' }, sender: { login: 'alice', type: 'User' } },
    })
    const heldIssue = await until(() => hubStore.repoItem('issues', 'acme/app', 7)?.data as MirrorIssue | undefined, (found) => found?.labels.some((label) => label.name === 'approved') === true)
    expect(heldIssue?.number).toBe(7)

    // A webhook PR: it lands in SQLite.
    sink?.delivery({
      id: 'd-pr',
      repo: REPO,
      event: 'pull_request',
      pr: 9,
      updatedAt: '2026-11-13T10:00:00Z',
      state: { action: 'opened', pull_request: { number: 9, title: 'PR 9', state: 'open', draft: false, merged: false, head: { sha: 'abc1234', ref: 'story/7' }, base: { ref: 'develop' }, updated_at: '2026-11-13T10:00:00Z', labels: [], body: 'Closes #7' } },
    })
    const heldPr = await until(() => hubStore.repoItem('prs', 'acme/app', 9)?.data as MirrorPr | undefined, (found) => found !== undefined)
    expect(heldPr?.number).toBe(9)

    // An agent-reported thread: it lands in SQLite.
    const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    cleanups.push(() => ws.terminate())
    await new Promise((resolve) => ws.once('open', resolve))
    ws.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'm1', agentVersion: '0', t3EnvironmentId: null, bootId: 'boot-1', lastSeq: 0 }))
    ws.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [linkThread(1)] }))
    await until(() => hubStore.listMachine('m1').length, (n) => n === 1)
    expect(hubStore.listMachine('m1')[0]?.data).toEqual(linkThread(1))

    // A ledger record: the dismiss verb rewrites the launch record in SQLite.
    const res = await fetch(`${hub.url}/api/rows/${encodeURIComponent(KEY7)}:dismiss`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(200)
    await until(() => (hubStore.listLedger('launch:')[0]?.data as { dismissedAt: string | null } | undefined)?.dismissedAt, (at) => at !== null && at !== undefined)

    // The state store's issue, PR, thread and ledger sets hold nothing.
    expect(Object.keys(await raw.getAllRecords('hub:threads:m1'))).toEqual([])
    expect(Object.keys(await raw.getAllRecords('launch'))).toEqual([])
    expect(Object.keys(await raw.getAllRecords('automation'))).toEqual([])
    expect(Object.keys(await raw.getAllRecords('hub:gh:acme/app:issues'))).toEqual([])
    expect(Object.keys(await raw.getAllRecords('hub:gh:acme/app:prs'))).toEqual([])
  })
})
