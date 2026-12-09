// The rows compute on a world of 2,200 stories, with heal records on a tenth of them and a few threads: the time of one recompute after a stamp move, and the effect of a burst of stamp moves.
// The timings print (ROWS_SCALE_MS) so a before/after reads off the run; the assertions only bound the burst.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import type { AutomationRecord, LedgerSnapshot } from '../../../src/core/model.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { threadOf } from '../../helpers/hub-rig.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
const NOW = new Date('2026-11-05T12:00:00.000Z')
const REPOS = ['acme/app', 'acme/web', 'acme/api', 'acme/docs']
const PER_REPO = 550
const META = (repo: string): MirrorMeta => ({ repo, defaultBranch: 'develop', etag: null })
const issue = (repo: string, number: number): MirrorIssue => ({
  number, title: `Story ${number}`, state: number % 3 === 0 ? 'closed' : 'open', stateReason: number % 3 === 0 ? 'completed' : null,
  body: `## Done when\n- [ ] it works (${number})\n\n## Won't\n- Anything else.\n\n${'Context line.\n'.repeat(30)}`, url: `https://github.com/${repo}/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: [{ name: 'story', color: '0e8a16' }, ...(number % 2 === 0 ? [{ name: 'approved', color: '0e8a16' }] : [])], comments: [],
})
const heal = (repo: string, number: number): AutomationRecord => ({ rule: 'heal:issue-stale', threadId: `story:${repo}#${number}`, key: `${number + 1}`, at: '2026-11-04T09:00:00.000Z', outcome: 'done', value: null } as unknown as AutomationRecord)

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const world = async () => {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  const automation: AutomationRecord[] = []
  for (const repo of REPOS) {
    const issues = Array.from({ length: PER_REPO }, (_, i) => issue(repo, i + 1))
    await mirror.saveIssues(repo, issues, issues.map((i) => i.number), [])
    const prs = Array.from({ length: 150 }, (_, i) => ({ number: 10_000 + i, title: `feat: ${i}`, state: 'open' as const, draft: false, baseRef: 'develop', headRef: `story/${i + 1}-x`, headSha: String(i).padStart(40, 'a'), updatedAt: '2026-11-04T09:00:00Z', createdAt: '2026-11-04T08:00:00Z', url: `https://github.com/${repo}/pull/${10_000 + i}`, labels: [], reviews: [], checks: [], body: `Closes #${i + 1}` }))
    await mirror.savePrs(repo, prs as never, prs.map((p) => p.number), [])
    await mirror.saveMeta(repo, META(repo))
    for (let n = 1; n <= PER_REPO; n += 10) automation.push(heal(repo, n))
    // The ledger's history: thousands of records of other rules, on threads the rows never name.
    for (let n = 0; n < 5000; n += 1) automation.push({ ...heal(repo, n), rule: 'heal:other', threadId: `thread-${repo}-${n}` } as AutomationRecord)
  }
  const github = createHubGithub({ store: state, repos: REPOS })
  const threadStore = createMemoryThreadStore()
  // 300 threads, each with 40 messages, on stories of the first repo (threadOf names acme/app).
  const threads = Array.from({ length: 300 }, (_, i) => {
    const t = threadOf(i + 1, 'p1')
    const message = t.messages[0]!
    return { ...t, messages: Array.from({ length: 40 }, (_unused, m) => ({ ...message, id: `m${m}`, text: `message ${m} ${'x'.repeat(200)}` })) }
  })
  await threadStore.replace('m1', { bootId: 'b1', lastSeq: 1, stale: false, threads })
  const link = createAgentLink({ store: threadStore, timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const ledger: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation }
  let version = 0
  const app = createHubApp({ token: TOKEN, version: '1', github, link, rows: { now: () => NOW, ledger: () => ledger, ledgerVersion: () => version } })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return { base, move: () => { version += 1 } }
}

let total = 0
const find = async (base: string): Promise<number> => {
  const started = performance.now()
  const res = await fetch(`${base}/api/rows?$limit=1`, { headers: auth })
  expect(res.status).toBe(200)
  const page = (await res.json()) as { total: number }
  total = page.total
  return performance.now() - started
}

describe('the rows compute at 2,200 rows', () => {
  it('prints the cold and warm recompute time, and a burst of stamp moves recomputes less than once per move', async () => {
    const { base, move } = await world()
    const cold = await find(base)
    const warm: number[] = []
    for (let i = 0; i < 3; i += 1) { move(); warm.push(await find(base)) }
    // Ten requests, each after a stamp move, sent together.
    const started = performance.now()
    await Promise.all(Array.from({ length: 10 }, async () => { move(); await find(base) }))
    const burst = performance.now() - started
    console.log(`ROWS_SCALE_MS total=${total} cold=${cold.toFixed(0)} warm=${warm.map((w) => w.toFixed(0)).join(',')} burst10=${burst.toFixed(0)}`)
    expect(burst).toBeLessThan(warm[0]! * 6 + 2000)
  }, 120_000)
})
