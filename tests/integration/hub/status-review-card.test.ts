// The nightly review asks one question: a repo whose policy starts only `approved` stories holds several ready ones without the label. They raise one card per repo, `env:<repo>@ready-approval`.
// Approve labels each story through `gh`; Leave them records the answer. A failed start waits on the review and asks nothing. No test touches Redis, a real `gh` or T3.
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore, writableSets } from '../../../packages/hub/src/index.ts'
import { createRowWrites } from '../../../packages/hub/src/row-writes.ts'
import type { AutomationRecord } from '../../../src/core/model.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue } from '../../../src/github-mirror/types.js'
import type { LaunchRecord } from '../../../src/core/model.ts'
import { createSharedReviewed } from '../../../src/state/shared-reviewed.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const NOW = new Date('2026-12-22T12:00:00.000Z')
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const DUE_ONE = '2026-12-21T09:00:00.000Z'
const DUE_TWO = '2026-12-22T09:00:00.000Z'
const REPO = 'acme/app'
const issue = (number: number, over: Partial<MirrorIssue> = {}): MirrorIssue => ({
  number, title: `story ${number}`, state: 'open', stateReason: null, body: `About story ${number}.\n\n## Done when\n- test: it works (${number})\n\n## Related\n\n- none found: story ${number}\n`, url: `https://github.com/${REPO}/issues/${number}`, updatedAt: '2026-11-10T00:00:00Z', createdAt: '2026-11-01T00:00:00Z',
  labels: [{ name: 'story' }], comments: [], parent: { number: 90, state: 'open', labels: ['epic'] }, ...over,
})

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  base: string
  automation: AutomationRecord[]
  ghCalls: string[]
}

const epic = issue(90, { title: 'EPIC: the app', labels: [{ name: 'epic' }], parent: null })

async function rig(stories: MirrorIssue[] = [1, 2, 3, 4].map((n) => issue(n)), launches: LaunchRecord[] = []): Promise<Rig> {
  const issues = [epic, ...stories]
  const shared = createMemoryStateStore()
  const mirrorState = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: mirrorState })
  await mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  const ghCalls: string[] = []
  const gh = { run: async (args: readonly string[]) => { ghCalls.push(args.join(' ')); return { stdout: '[]', stderr: '' } } }
  const automation: AutomationRecord[] = []
  const github = createHubGithub({ store: mirrorState, repos: [REPO] })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    stateStore: shared,
    github,
    link,
    allowCommands: true,
    statusReview: { sync: async () => undefined, records: () => automation.filter((r) => r.threadId === 'status-review'), record: async (record) => void automation.push(record) },
    rows: { now: () => NOW, projects: () => [], writes: createRowWrites({ store: shared, now: () => NOW, warn: () => undefined, host: 'hub-test' }), ledgerVersion: () => automation.length, ledger: () => ({ launches, adopted: {}, snoozes: [], automation }) },
    githubWrites: { gh, reviewed: createSharedReviewed({ store: writableSets(shared, ['reviewed'], ['ledger:changes']), now: () => NOW }) },
  })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  return { base, automation, ghCalls }
}

interface Card { key: string; title: string; presentation: { section: string; label: string; primary?: string; decision?: { question: string; why: string; options: Array<{ op: string; label: string }>; pick?: string } } }
const rowsOf = async (r: Rig, section: string): Promise<Card[]> => ((await (await fetch(`${r.base}/api/rows?section=${section}&$limit=500`, { headers: auth })).json()) as { data: Card[] }).data
const press = (r: Rig, op: 'approve' | 'dismiss'): Promise<Response> => fetch(`${r.base}/api/rows/${encodeURIComponent(KEY)}:${op}`, { method: 'POST', headers: auth, body: '{}' })
const KEY = 'env:acme/app@ready-approval'
const waits = (n: number) => ({ kind: 'needs-approval', subject: `story:${REPO}#${n}`, detail: `#${n} is ready`, clears: 'add the label' })
const report = (r: Rig, dueAt: string, stalls: object[]): void => void r.automation.push({ threadId: 'status-review', rule: 'status-review', key: dueAt, value: JSON.stringify({ kind: 'report', stalls, repairs: [], stories: [] }), at: dueAt })

describe('the ready-stories question of the nightly review', () => {
  it('asks once per repo, naming every story, and raises nothing for an owner step or a repair', async () => {
    const r = await rig()
    report(r, DUE_ONE, [{ kind: 'owner-step-waiting', subject: `story:${REPO}#1`, detail: 'waited 4 days', clears: 'the owner step' }])
    expect(await rowsOf(r, 'needs-you')).toEqual([])
    report(r, DUE_TWO, [waits(1), waits(2), waits(3)])
    const cards = await rowsOf(r, 'needs-you')
    expect(cards.map((c) => c.key)).toEqual([KEY])
    expect(cards[0]?.presentation.decision?.why).toContain('[#2](')
    expect(cards[0]?.presentation.decision?.options.map((o) => o.label)).toEqual(['Leave them', 'Approve all 3'])
  })

  it('raises no card for one or two stories', async () => {
    const r = await rig()
    report(r, DUE_TWO, [waits(1), waits(2)])
    expect(await rowsOf(r, 'needs-you')).toEqual([])
  })

  it('leaves out a story that got the label or closed since the report', async () => {
    const r = await rig([issue(1), issue(2), issue(3, { labels: [{ name: 'story' }, { name: 'approved' }] }), issue(4)])
    report(r, DUE_TWO, [waits(1), waits(2), waits(3), waits(4)])
    const [card] = await rowsOf(r, 'needs-you')
    expect(card?.title).toContain('3 ready stories')
    expect(card?.presentation.decision?.why).not.toContain('[#3](')
  })

  it('labels each story on Approve, and the card leaves', async () => {
    const r = await rig()
    report(r, DUE_TWO, [waits(1), waits(2), waits(3)])
    await rowsOf(r, 'needs-you')
    expect((await press(r, 'approve')).status).toBe(200)
    for (const n of [1, 2, 3]) expect(r.ghCalls).toContain(`api repos/${REPO}/issues/${n}/labels -X POST -f labels[]=approved`)
    expect(await rowsOf(r, 'needs-you')).toEqual([])
  })

  it('stays away after Leave them, labels nothing, and asks again only about new stories', async () => {
    const r = await rig([1, 2, 3, 4, 5, 6].map((n) => issue(n)))
    report(r, DUE_ONE, [waits(1), waits(2), waits(3)])
    await rowsOf(r, 'needs-you')
    expect((await press(r, 'dismiss')).status).toBe(200)
    expect(r.ghCalls.filter((c) => c.includes('labels[]='))).toEqual([])
    report(r, DUE_TWO, [waits(1), waits(2), waits(3), waits(4), waits(5)])
    expect(await rowsOf(r, 'needs-you')).toEqual([])
    report(r, '2026-12-22T10:00:00.000Z', [waits(1), waits(2), waits(3), waits(4), waits(5), waits(6)])
    expect((await rowsOf(r, 'needs-you'))[0]?.title).toContain('3 ready stories')
  })
})

describe('a start that failed, while the nightly review runs', () => {
  const failedAt = '2026-12-21T12:00:00.000Z'
  const launch: LaunchRecord = { threadId: 'dk.c3Rvcnk6YWNtZS9hcHAjMQ.0001', subjectKey: `story:${REPO}#1`, kind: 'start', commandId: 'c1', attempts: 1, branch: null, createdAt: failedAt, attemptedAt: failedAt, sentAt: null, step: 'worktree', errorCode: 'internal', errorText: 'spawn git ENOENT', dismissedAt: null }

  it('waits on the review and keeps its Retry, and returns to Needs you when no review has reported', async () => {
    const quiet = await rig([issue(1)], [launch])
    expect((await rowsOf(quiet, 'needs-you')).map((c) => c.key)).toEqual([`story:${REPO}#1`])
    const live = await rig([issue(1)], [launch])
    report(live, DUE_TWO, [])
    expect(await rowsOf(live, 'needs-you')).toEqual([])
    const [row] = await rowsOf(live, 'waiting')
    expect(row?.key).toBe(`story:${REPO}#1`)
    expect(row?.presentation.label).toContain('The nightly review tries again')
    expect(JSON.stringify(row?.presentation)).toContain('"retry"')
  })
})
