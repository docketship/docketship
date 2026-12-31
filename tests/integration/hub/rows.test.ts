// #2055: the hub's `rows` service builds rows from its GitHub mirror and agent threads. No test spawns `gh` or reaches the network; the clock,
// ledger and policy are injected, and `derive` is a spy over the bridge's `deriveRows`.
import { readFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { ThreadSchema } from '@docketship/contracts'
import type { z } from 'zod'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore, type ThreadStore } from '../../../packages/hub/src/index.ts'
import { ROW_SECTIONS, RowSchema, serviceSchemas } from '../../../packages/hub/src/schemas.ts'
import { SECTIONS, type Row, type Sources, type ThreadFacts } from '../../../src/core/model.js'
import { deriveRows } from '../../../src/core/derive.js'
import { graphFromMirror, workFromMirror } from '../../../src/github-mirror/adapters/picker.js'
import { createPickerMirrorSource } from '../../../src/github-mirror/adapters/picker-source.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorMeta, MirrorPr } from '../../../src/github-mirror/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { issueFactsFromGraph, prSnapshotsFromWorkGraph, workGraphOf } from '../../../packages/hub/src/github-read/github-source.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const auth = { Authorization: `Bearer ${TOKEN}` }
const NOW = new Date('2026-11-05T12:00:00.000Z')

const issue = (number: number, title: string, labels: string[], state: 'open' | 'closed' = 'open'): MirrorIssue => ({
  number,
  title,
  state,
  stateReason: state === 'closed' ? 'completed' : null,
  body: `## Done when\n- [ ] it works (${number})\n`,
  url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: labels.map((name) => ({ name, color: '0e8a16' })),
  comments: [],
})
const ISSUES = [issue(7, 'Hub serves rows', ['story', 'approved']), issue(8, 'Another story', ['story']), issue(9, 'An epic', ['epic'])]
const PRS: MirrorPr[] = [{ number: 40, title: 'feat: hub rows', state: 'open', draft: false, baseRef: 'develop', headRef: 'story/7-hub-rows', headSha: 'a'.repeat(40), updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'success' }]
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }

const b64 = (text: string): string => Buffer.from(text).toString('base64url')
const THREAD_ID = `dk.${b64(`story:${REPO}#8`)}.0001`
const iso = (text: string): string => new Date(text).toISOString()

type AgentThread = z.infer<typeof ThreadSchema>
const agentThread: AgentThread = {
  threadId: THREAD_ID,
  title: 'Work story 8',
  projectId: 'p1',
  createdAt: iso('2026-11-05T11:00:00Z'),
  updatedAt: iso('2026-11-05T11:55:00Z'),
  settledAt: null,
  archivedAt: null,
  deletedAt: null,
  branch: 'story/8-another',
  worktreePath: '/tmp/wt',
  parentThreadId: null,
  runs: [{ status: 'running', ordinal: 1, requestedAt: iso('2026-11-05T11:00:30Z'), runId: 'run-1' }],
  messages: [
    { id: 'm2', role: 'assistant', createdAt: iso('2026-11-05T11:50:00Z'), text: 'GOAL: build it', streaming: false, createdBy: null },
    { id: 'm1', role: 'user', createdAt: iso('2026-11-05T11:00:10Z'), text: 'Work story 8', streaming: false, createdBy: null },
  ],
  openUserInput: null,
  subagents: [],
  scheduledTasks: [],
  modelSelection: null,
}
/** The same thread as `deriveRows` reads it, written out by hand (newest message first). */
const threadFacts: ThreadFacts = {
  threadId: THREAD_ID,
  createdAt: agentThread.createdAt,
  updatedAt: agentThread.updatedAt,
  settledAt: null,
  archivedAt: null,
  deletedAt: null,
  lastVisitedAt: null,
  branch: 'story/8-another',
  relationshipToParent: null,
  parentThreadId: null,
  pullRequests: [],
  runs: agentThread.runs,
  messages: agentThread.messages,
  openUserInput: null,
  subagents: [],
}

const emptySources = (): Pick<Sources, 'ledger' | 'policy'> => ({ ledger: { launches: [], adopted: {}, snoozes: [], automation: [] }, policy: { repos: {} } })

/** `deriveRows` on the fixture, called straight: the same mirror records through the bridge's own mappers. */
const direct = (issues: readonly MirrorIssue[], threads: readonly ThreadFacts[]): Row[] => {
  const graph = graphFromMirror(META, issues)
  const work = workFromMirror(META, PRS).work
  const { prs, envs } = prSnapshotsFromWorkGraph(workGraphOf([graph], [work]))
  const github = { issues: issueFactsFromGraph(graph, { now: NOW }), prs, envs, problem: null }
  return deriveRows({ github, t3: { threads: [...threads], problem: null }, ...emptySources() }, NOW).rows.filter((row) => !row.hidden)
}

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const hub = async (threads: readonly AgentThread[] = [agentThread], meta: MirrorMeta = META) => {
  const state = createMemoryStateStore()
  const mirrorStore = createStateStoreMirrorStore({ store: state })
  await mirrorStore.saveIssues(REPO, [...ISSUES], ISSUES.map((i) => i.number), [])
  await mirrorStore.savePrs(REPO, [...PRS], PRS.map((p) => p.number), [])
  await mirrorStore.saveMeta(REPO, meta)
  const github = createHubGithub({ store: state, repos: [REPO] })
  const threadStore: ThreadStore = createMemoryThreadStore()
  await threadStore.replace('m1', { bootId: 'b1', lastSeq: 1, stale: false, threads })
  const link = createAgentLink({ store: threadStore, timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const derived: number[] = []
  const derive: typeof deriveRows = (sources, now, cache) => {
    derived.push(1)
    return deriveRows(sources, now, cache)
  }
  const app = createHubApp({ token: TOKEN, version: '1', github, link, rows: { now: () => NOW, derive } })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return { base, github, derived, threadStore, state, app }
}

interface RowsPage {
  total: number
  limit: number
  skip: number
  data: Row[]
}
const rowsOf = async (base: string, query = ''): Promise<RowsPage> => {
  const res = await fetch(`${base}/api/rows${query}`, { headers: auth })
  expect(res.status).toBe(200)
  return (await res.json()) as RowsPage
}

const closeIssue7: unknown = {
  type: 'delivery',
  id: 'relay-delivery-close-7',
  repo: REPO,
  event: 'issues',
  issue: 7,
  updatedAt: '2026-11-05T11:30:00Z',
  state: {
    action: 'closed',
    issue: {
      number: 7,
      title: 'Hub serves rows',
      state: 'closed',
      state_reason: 'completed',
      body: ISSUES[0]?.body,
      html_url: `https://github.com/${REPO}/issues/7`,
      updated_at: '2026-11-05T11:30:00Z',
      created_at: '2026-11-01T08:00:00Z',
      closed_at: '2026-11-05T11:30:00Z',
      labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }],
      assignees: [],
    },
  },
}

describe('hub rows service (#2055)', () => {
  it('serves every row in the documented row schema', async () => {
    const { base } = await hub()
    for (const row of (await rowsOf(base, '?$limit=100')).data) expect(RowSchema.safeParse(row).success, row.key).toBe(true)
    expect([...ROW_SECTIONS]).toEqual([...SECTIONS])
    expect(serviceSchemas.rows.find.result.shape.data.element).toBe(RowSchema)
  })

  it('changes the row of an issue a relay frame closes on the next GET', async () => {
    const { base, github } = await hub()
    const before = await rowsOf(base, '?$limit=100')
    const key = `story:${REPO}#7`
    expect(await github.applyDelivery(closeIssue7)).toEqual({ applied: true, backfilled: false })
    const after = await rowsOf(base, '?$limit=100')
    const closed = after.data.find((row) => row.key === key)
    const expected = direct([{ ...issue(7, 'Hub serves rows', ['story', 'approved'], 'closed'), updatedAt: '2026-11-05T11:30:00Z', body: ISSUES[0]?.body ?? '' }, ...ISSUES.slice(1)], [threadFacts]).find((row) => row.key === key)
    expect(closed?.state).toEqual(JSON.parse(JSON.stringify(expected?.state)))
    expect(closed?.state).not.toEqual(before.data.find((row) => row.key === key)?.state)
  })

  it('changes a row on the next GET when an agent reports a thread change', async () => {
    const { base, threadStore } = await hub([])
    const key = `story:${REPO}#8`
    const idle = (await rowsOf(base, '?$limit=100')).data.find((row) => row.key === key)
    await threadStore.apply('m1', { seq: 2, threads: [agentThread], removedThreadIds: [] })
    const busy = (await rowsOf(base, '?$limit=100')).data.find((row) => row.key === key)
    expect(idle?.state.kind).not.toBe('busy')
    expect(busy?.state.kind).toBe('busy')
  })

  it('derives once for repeated GETs with no change, and again after the mirror changes', async () => {
    const { base, github, derived } = await hub()
    await rowsOf(base)
    await rowsOf(base, '?kind=story')
    await rowsOf(base, '?$skip=1')
    await fetch(`${base}/api/rows/${encodeURIComponent(`story:${REPO}#8`)}`, { headers: auth })
    expect(derived).toHaveLength(1)
    await github.applyDelivery(closeIssue7)
    await rowsOf(base)
    await rowsOf(base)
    expect(derived).toHaveLength(2)
  })

  it('filters by repo (any case), kind and section, sorts, and pages', async () => {
    const { base } = await hub()
    const all = (await rowsOf(base, '?$limit=100')).data
    const stories = await rowsOf(base, '?kind=story&$limit=100')
    expect(stories.data.map((row) => row.key)).toEqual(all.filter((row) => row.kind === 'story').map((row) => row.key))
    expect((await rowsOf(base, '?repo=ACME/App&$limit=100')).total).toBe(all.length)
    expect((await rowsOf(base, '?repo=other/repo')).total).toBe(0)
    const section = all[0]?.presentation.section
    expect(section).toBeDefined()
    const inSection = await rowsOf(base, `?section=${section}&$limit=100`)
    expect(inSection.data.every((row) => row.presentation.section === section)).toBe(true)
    const desc = await rowsOf(base, '?$sort[key]=-1&$limit=100')
    expect(desc.data.map((row) => row.key)).toEqual(all.map((row) => row.key).reverse())
    const paged = await rowsOf(base, '?$limit=1&$skip=1')
    expect(paged).toMatchObject({ total: all.length, limit: 1, skip: 1 })
    expect(paged.data.map((row) => row.key)).toEqual([all[1]?.key])
    expect((await rowsOf(base, '?$limit=100000')).limit).toBe(5000)
  })

  it('returns one row by its URL-encoded key and a 404 for an unknown key', async () => {
    const { base } = await hub()
    const key = `story:${REPO}#8`
    const res = await fetch(`${base}/api/rows/${encodeURIComponent(key)}`, { headers: auth })
    const text = await res.clone().text()
    expect(res.status, text).toBe(200)
    expect(((await res.json()) as Row).key).toBe(key)
    expect((await fetch(`${base}/api/rows/${encodeURIComponent('story:acme/app#999')}`, { headers: auth })).status).toBe(404)
  })

  it.each(['bogus=2', '$foo=1', 'kind=nope', 'section=nope', '$sort[bogus]=1', '$limit=abc', 'children=x'])('rejects the query ?%s with 400', async (query) => {
    const { base } = await hub()
    expect((await fetch(`${base}/api/rows?${query}`, { headers: auth })).status).toBe(400)
  })

  it('serves an empty page when the hub mirrors no repo', async () => {
    const app = createHubApp({ token: TOKEN, version: '1' })
    const { server, base } = await listenHub(app)
    servers.push(server)
    expect(await rowsOf(base)).toEqual({ total: 0, limit: 10, skip: 0, data: [] })
  })

  // docketship#425: a branch the mirror's work read found, with no PR naming it, is a row of kind `branch`.
  it('#425: serves a pushed branch no PR names as a branch row that reads its author, commit count and last push and opens on GitHub', async () => {
    const pushed = (name: string, over: Record<string, unknown> = {}) => ({ name, sha: 'c'.repeat(40), author: 'reviewer-one', authorIsBot: false, lastCommitAt: '2026-10-21T10:00:00Z', ahead: 94, hasPr: false, ...over });
    const meta: MirrorMeta = { ...META, ext: { pushedBranches: [pushed('study/six-folders'), pushed('story/7-hub-rows'), pushed('bot-work', { author: 'dependabot[bot]', authorIsBot: true }), pushed('stale-work', { lastCommitAt: '2026-01-01T00:00:00Z' })] } };
    const { base } = await hub([agentThread], meta);
    const page = await rowsOf(base, '?kind=branch');
    expect(page.data.map((row) => row.key)).toEqual([`branch:${REPO}@study/six-folders`]);
    const row = page.data[0]!;
    expect(row.presentation.label).toBe('Branch with no PR: reviewer-one, 94 commits, last push 2026-10-21');
    expect(row.url).toBe(`https://github.com/${REPO}/tree/study/six-folders`);
    expect(row.presentation.actions.map((a) => a.op)).toEqual(['open-branch']);
  });

  it('derives again after another reader appends to the mirror change log (the picker source on the same state store)', async () => {
    const { base, state, derived } = await hub()
    await rowsOf(base)
    await rowsOf(base)
    expect(derived).toHaveLength(1)
    const graphIssue = { number: 7, title: 'Hub serves rows (renamed)', state: 'OPEN' as const, stateReason: null, body: ISSUES[0]?.body ?? '', url: `https://github.com/${REPO}/issues/7`, updatedAt: '2026-11-05T10:00:00Z', labels: ['story', 'approved'], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [] }
    await createPickerMirrorSource({ store: createStateStoreMirrorStore({ store: state }) }).save(REPO, { etag: null, graph: { repo: REPO, defaultBranch: 'develop', issues: [graphIssue] } })
    const page = await rowsOf(base, '?$limit=100')
    expect(derived).toHaveLength(2)
    expect(page.data.find((row) => row.key === `story:${REPO}#7`)?.title).toBe('Hub serves rows (renamed)')
  })

  it('answers a malformed percent-escape in a row key with 400, and decodes the key once', async () => {
    const { base } = await hub()
    expect((await fetch(`${base}/api/rows/story%3Aacme%2Fapp%E0%A4%A`, { headers: auth })).status).toBe(400)
    // `%2525` is a literal `%25`; a second decode would turn it into `%` and a third into nothing, and `%253A` would reach `:` and find the row.
    // Decoded once, a double-encoded key reads `story%3A...`, which is not a row key: 400, as GET /api/rows/{id}/log answers.
    expect((await fetch(`${base}/api/rows/${encodeURIComponent(encodeURIComponent(`story:${REPO}#8`))}`, { headers: auth })).status).toBe(400)
    expect((await fetch(`${base}/api/rows/${encodeURIComponent('acme/app#8')}`, { headers: auth })).status).toBe(400)
    expect((await fetch(`${base}/api/rows/${encodeURIComponent('story:acme/none#999')}`, { headers: auth })).status).toBe(404)
    expect((await fetch(`${base}/api/rows/${encodeURIComponent(`story:${REPO}#8`)}`, { headers: auth })).status).toBe(200)
  })

  it('serves copies: a caller that edits a returned row does not change the next read', async () => {
    const { app } = await hub()
    const rows = app.service('api/rows')
    const first = await rows.find({ query: { $limit: 100 } })
    const title = first.data[0]?.title
    for (const row of first.data) {
      row.title = 'edited'
      row.state.kind = 'edited'
    }
    const second = await rows.find({ query: { $limit: 100 } })
    expect(second.data[0]?.title).toBe(title)
    expect(second.data.every((row: { state: { kind: string } }) => row.state.kind !== 'edited')).toBe(true)
    const one = await rows.get(first.data[0]?.key)
    one.title = 'edited again'
    expect((await rows.get(first.data[0]?.key)).title).toBe(title)
  })

  it('#2069: a lowercase route and a lowercase relay frame land under the registry spelling, so row keys read story:Example-Org/Web-App#7', async () => {
    const CANON = 'Example-Org/Web-App'
    const state = createMemoryStateStore()
    const mirrorStore = createStateStoreMirrorStore({ store: state })
    await mirrorStore.saveIssues(CANON, [...ISSUES], ISSUES.map((i) => i.number), [])
    await mirrorStore.savePrs(CANON, [...PRS], PRS.map((p) => p.number), [])
    const github = createHubGithub({ store: state, repos: [CANON] })
    const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
    const app = createHubApp({ token: TOKEN, version: '1', github, link, rows: { now: () => NOW } })
    const { server, base } = await listenHub(app)
    servers.push(server)

    const route = await fetch(`${base}/api/repos/example-org/web-app/issues/7`, { headers: auth })
    expect(route.status).toBe(200)
    const frame = JSON.parse(readFileSync(new URL('../../fixtures/hub/relay-issues-frame.json', import.meta.url), 'utf8')) as Record<string, unknown>
    expect(await github.applyDelivery({ ...frame, repo: 'example-org/web-app' })).toEqual({ applied: true, backfilled: false })
    expect(((await (await fetch(`${base}/api/repos/example-org/web-app/issues/7`, { headers: auth })).json()) as { title: string }).title).toBe('Hub serves the GitHub mirror (renamed)')

    const keys = (await rowsOf(base, '?$limit=100')).data.map((row) => row.key)
    expect(keys).toContain(`story:${CANON}#7`)
    expect(keys.filter((key) => key.includes('/')).every((key) => key.includes(CANON))).toBe(true)
  })
})
