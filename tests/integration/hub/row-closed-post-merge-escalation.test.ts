// docketship#4512: a post-merge run that fails three times parks the story its PR closed, and that story is usually closed already. Over `GET /api/rows` the closed story with an
// `escalated` record for its merge sha and an unanswered parked post-merge question reads `needs-you` and its card shows the question. Any other closed story stays `done`.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp, createHubGithub } from '../../../packages/hub/src/index.ts'
import type { AutomationRecord, LedgerSnapshot } from '../../../src/core/model.js'
import { postMergeQuestion } from '../../../src/core/park-question.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const SHA = 'c0ffee1234567890c0ffee1234567890c0ffee12'
const OTHER_SHA = 'beef1234567890beef1234567890beef12345678'
const NOW = new Date('2026-11-27T12:00:00.000Z')
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
const auth = { Authorization: `Bearer ${TOKEN}` }

const question = postMergeQuestion({ repo: REPO, pr: 50, sha: SHA, what: '3 failed runs' })
const parked = (q: { id: string; text: string }): string => `\n## Parked\n\n- ${q.text}\n  <!-- docketship:park ${q.id} -->\n`
const closedStory = (number: number, body: string, labels: string[]): MirrorIssue => ({
  number,
  title: `Story ${number}`,
  state: 'closed',
  stateReason: 'completed',
  body: `About ${number}.\n\n## Done when\n- [x] it works (${number})\n${body}`,
  url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-27T10:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  closedAt: '2026-11-27T09:00:00Z',
  labels: labels.map((name) => ({ name, color: '0e8a16' })),
  comments: [],
})

const record = (rule: AutomationRecord['rule'], key: string, value: string | null, at = '2026-11-27T09:30:00.000Z'): AutomationRecord => ({ threadId: `pr:${REPO}#50`, rule, key, value, at })
const intent = (sha: string): AutomationRecord => record('post-merge-intent', sha, JSON.stringify({ repo: REPO, pr: 50, repoDir: '/repo/dir' }), '2026-11-27T09:00:00.000Z')

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

async function rows(issues: MirrorIssue[], automation: AutomationRecord[]): Promise<PageRow[]> {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  await mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, META)
  const github = createHubGithub({ store: state, repos: [REPO] })
  const ledger: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation }
  const app = createHubApp({ token: TOKEN, version: '1', github, rows: { now: () => NOW, ledger: () => ledger } })
  const { server, base } = await listenHub(app)
  servers.push(server)
  const res = await fetch(`${base}/api/rows?$limit=100`, { headers: auth })
  expect(res.status).toBe(200)
  return ((await res.json()) as { data: PageRow[] }).data
}

const rowOf = (all: PageRow[], number: number): PageRow => {
  const row = all.find((r) => r.key === `story:${REPO}#${number}`)
  expect(row).toBeDefined()
  return row!
}

const ESCALATED = [intent(SHA), record('post-merge', SHA, null), record('post-merge', SHA, 'failed'), record('post-merge', SHA, 'escalated')]

describe('a closed story parked by an escalated post-merge run', () => {
  it('reads needs-you and its card shows the parked question', async () => {
    const all = await rows([closedStory(7, parked(question), ['story', 'needs-decision'])], ESCALATED)
    const row = rowOf(all, 7)
    expect(row.presentation.section).toBe('needs-you')
    expect(row.presentation.decision?.question).toContain(`post-merge check of ${REPO}#50`)
    expect(row.presentation.decision?.why).toContain(SHA.slice(0, 7))
    expect(row.presentation.decision?.questions?.[0]?.options.map((o) => o.label)).toEqual(['Find the cause and fix it in a new PR (Recommended)', 'Accept the merged change as it is'])
  })

  it('offers thread-on-this, the verb the hub launches the fix thread with (docketship#4678)', async () => {
    const all = await rows([closedStory(7, parked(question), ['story', 'needs-decision'])], ESCALATED)
    const action = rowOf(all, 7).presentation.actions.find((a) => a.op === 'thread-on-this')
    expect(action).toBeDefined()
    expect(action?.disabled).toBeUndefined()
  })

  it('reads done when the parked question has an Answer child', async () => {
    const answered = `\n## Parked\n\n- ${question.text}\n  <!-- docketship:park ${question.id} -->\n  - Answer: (b) accept the merged change\n`
    const all = await rows([closedStory(7, answered, ['story'])], ESCALATED)
    expect(rowOf(all, 7).presentation.section).toBe('done')
  })

  it('reads done when the merge sha has no escalated record', async () => {
    const all = await rows([closedStory(7, parked(question), ['story', 'needs-decision'])], [intent(SHA), record('post-merge', SHA, 'failed')])
    expect(rowOf(all, 7).presentation.section).toBe('done')
  })

  it('reads done when the escalated record is for another merge sha', async () => {
    const all = await rows([closedStory(7, parked(question), ['story', 'needs-decision'])], [intent(OTHER_SHA), record('post-merge', OTHER_SHA, 'escalated')])
    expect(rowOf(all, 7).presentation.section).toBe('done')
  })

  it('reads done for a closed story with a parked question of another kind', async () => {
    const other = { id: 'budget hour', text: 'Owner-only: spend. docketship stopped spending on this story: its hour budget ran out. Grant it a new budget window?' }
    const all = await rows([closedStory(7, parked(other), ['story', 'needs-decision'])], ESCALATED)
    expect(rowOf(all, 7).presentation.section).toBe('done')
  })
})
