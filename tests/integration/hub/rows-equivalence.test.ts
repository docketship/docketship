// #2055: the hub's rows equal the bridge's rows. One set of raw fixtures (a statev2.sqlite and a GitHub graph) feeds both sides.
// Expected: the bridge's own path (`createT3Source` over the sqlite, `createGithubSource` over the graph, `deriveRows`).
// Actual: the real agent reads the same sqlite over the agent link into the hub, the mirror is filled from the same graph, and GET /api/rows serves the rows.
import type { Server } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgent, createT3Commands, createT3ThreadReader, createWsSocketFactory, type Agent } from '../../../packages/agent/src/index.js'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore, readOnlyView, type AgentLink } from '../../../packages/hub/src/index.ts'
import { queueKeysOf } from '../../../src/launch/shared-start-queue.js'
import { deriveRows } from '../../../src/core/derive.js'
import { readRepoFile } from '../../../src/policy/repo-file.js'
import { createPolicySource } from '../../../packages/hub/src/github-read/policy-source.js'
import { decorateQueuedRows } from '../../../src/launch/start-queue.js'
import type { GitHubPort } from '../../../src/ports/types.js'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import type { LedgerSnapshot, PolicySnapshot } from '../../../src/core/model.js'
import type { Row } from '../../../src/core/model.js'
import { createPickerMirrorSource } from '../../../src/github-mirror/adapters/picker-source.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { Graph, GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import type { OpenPr, RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'
import { createGithubSource } from '../../../packages/hub/src/github-read/github-source.js'
import { createT3Source } from '../../../packages/agent/src/source/t3-source.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createFixture, fakeClient } from '../agent/agent-fixture.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const auth = { Authorization: `Bearer ${TOKEN}` }
const NOW = new Date('2026-11-05T12:00:00.000Z')
const DONE_WHEN = '## Done when\n- test: it works\n'

// ---- GitHub fixtures -------------------------------------------------------------------------------------------------------------

const issue = (number: number, change: Partial<GraphIssue> = {}): GraphIssue => ({
  number,
  title: `Issue ${number}`,
  state: 'OPEN',
  stateReason: null,
  body: DONE_WHEN,
  url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-04T00:00:00Z',
  createdAt: '2026-11-01T00:00:00Z',
  labels: ['story', 'approved'],
  parent: null,
  blockedBy: { total: 0, nodes: [] },
  comments: [],
  prs: [],
  ...change,
})
const under = (number: number, parent: number, change: Partial<GraphIssue> = {}): GraphIssue => issue(number, { parent: { number: parent, state: 'OPEN', labels: ['epic'] }, ...change })
const marker = (json: Record<string, unknown>): string => `<!-- conductor: ${JSON.stringify(json)} -->\n${DONE_WHEN}`

const subIssue = (number: number) => ({ number, state: 'OPEN' as const, body: DONE_WHEN, title: `Issue ${number}`, labels: [] as string[], updatedAt: '2026-11-04T00:00:00Z' })

const graph = (): Graph => ({
  repo: REPO,
  defaultBranch: 'develop',
  issues: [
    issue(1), // a story whose thread lost its worktree
    issue(2), // a story whose thread runs a tool and holds a subagent
    issue(3), // a story whose thread has a cancelled question and a GOAL line beyond the message window
    issue(4, { body: `${DONE_WHEN}${marker({ status: 'deferred', until: '2026-11-06', reason: 'later' })}` }), // deferred past today
    issue(5, { prs: [{ number: 40, state: 'OPEN', baseRefName: 'develop', body: 'Closes #5' }] }), // a story with a held PR and a PR link on its thread
    under(6, 7, { body: `${DONE_WHEN}${marker({ status: 'needs-input', reason: 'which table?' })}` }), // a story with a parked question
    issue(7, {
      labels: ['epic'],
      body: '## Stories\n- #6: Issue 6\n- #8: Issue 8\n- #9: Issue 9\n',
      subIssues: { nodes: [subIssue(6), subIssue(8), subIssue(9)], hasNextPage: false },
    }),
    under(8, 7), // a story with a lint finding
    under(9, 7, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-11-03T00:00:00Z' }),
  ],
})

const openPr = (number: number, headRef: string, closing: number[]): OpenPr => ({
  number,
  title: `PR ${number}`,
  url: `https://github.com/${REPO}/pull/${number}`,
  isDraft: false,
  mergeable: 'MERGEABLE',
  baseRef: 'develop',
  headRef,
  headSha: `${number}`.padEnd(40, 'a'),
  labels: ['review'],
  closingIssues: closing,
  checks: 'success',
  createdAt: '2026-11-04T10:00:00Z',
  body: closing.map((n) => `Closes #${n}`).join('\n'),
  reviewDecision: null,
  files: ['src/a.ts'],
  filesTruncated: false,
})
const work = (): RepoWorkHeld => ({
  work: { repo: REPO, defaultBranch: 'develop', prs: [openPr(40, 'story/5-held-pr', [5]), openPr(41, 'story/99-unrelated', [])], branches: [] },
  pullsEtag: null,
  checkEtags: {},
})

const LINT = new Map<number, readonly string[]>([[8, ['story 8 has no ## Related section']]])
const lintOf = (repo: string): ReadonlyMap<number, readonly string[]> | undefined => (repo === REPO ? LINT : undefined)
const reviewedShaOf = (prKey: string): string | null => (prKey === `pr:${REPO}#40` ? '40'.padEnd(40, 'a') : null)

// ---- T3 fixtures (statev2.sqlite) ------------------------------------------------------------------------------------------------

const b64 = (text: string): string => Buffer.from(text).toString('base64url')
const dk = (subject: string, tail: string): string => `dk.${b64(subject)}.${tail}`
const T = (hhmm: string): string => `2026-11-05T${hhmm}:00.000Z`
const GONE = '/nonexistent/wt-1'

const buildSqlite = () => {
  const fx = createFixture('2026-11-05T00:00:00.000Z')
  const db = new DatabaseSync(fx.dbPath)
  let n = 0
  const id = (): string => `x-${++n}`
  const request = (threadId: string, nodeId: string, status: string, createdAt: string, resolvedAt: string | null): void => {
    db.prepare('INSERT INTO orchestration_v2_projection_runtime_requests (runtime_request_id, thread_id, kind, status, created_at, payload_json, node_id, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id(), threadId, 'user_input', status, createdAt, '{}', nodeId, resolvedAt)
  }
  const item = (threadId: string, type: string, status: string, ordinal: number, updatedAt: string, payload: Record<string, unknown>, nodeId: string | null = null): void => {
    db.prepare('INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json, node_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id(), threadId, null, ordinal, type, status, updatedAt, JSON.stringify(payload), nodeId)
  }

  // Story 2: running thread, visited before its newest message, a running command, a subagent child, a latest item.
  const s2 = dk(`story:${REPO}#2`, 'a1')
  fx.thread(s2, T('11:55'), { payload: { branch: 'story/2-tool', lastVisitedAt: T('11:10') } })
  fx.run(s2, 1, 'running', 'run-s2-1')
  fx.message(s2, 'user', T('11:00'), 'Work story 2')
  fx.message(s2, 'assistant', T('11:50'), 'GOAL: build story 2')
  item(s2, 'command_execution', 'running', 1, T('11:54'), { startedAt: T('11:53') })
  item(s2, 'reasoning', 'completed', 2, T('11:55'), {})
  db.prepare('INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, ?)').run(id(), s2, 'running', 'child-2')
  fx.thread('child-2', T('11:56'), { payload: { lineage: { parentThreadId: s2, relationshipToParent: 'subagent' } } })
  fx.run('child-2', 1, 'running', 'run-child-2-1')
  fx.message('child-2', 'assistant', T('11:56'), 'sub work')

  // Story 3: ended thread; its GOAL line is older than the 6 newest messages; its newest user_input request was cancelled.
  const s3 = dk(`story:${REPO}#3`, 'b1')
  fx.thread(s3, T('11:40'), { payload: { branch: 'story/3-cancelled' } })
  fx.run(s3, 1, 'completed', 'run-s3-1')
  fx.message(s3, 'assistant', T('10:00'), 'GOAL: ship story 3')
  for (let i = 1; i <= 7; i += 1) fx.message(s3, i % 2 === 0 ? 'assistant' : 'user', T(`10:${String(10 + i)}`), `message ${i}`)
  request(s3, 'node-3', 'cancelled', T('11:20'), T('11:30'))
  item(s3, 'user_input_request', 'completed', 1, T('11:20'), { questions: [{ question: 'Which table?' }] }, 'node-3')

  // Story 6: ended thread whose only GOAL line is older than the 6 newest messages, and no question: the row reads the line from `goalLineSeen`.
  const s6 = dk(`story:${REPO}#6`, 'e1')
  fx.thread(s6, T('11:35'), { payload: { branch: 'story/6-goal' } })
  fx.run(s6, 1, 'completed', 'run-s6-1')
  fx.message(s6, 'assistant', T('09:00'), 'GOAL: land story 6')
  for (let i = 1; i <= 7; i += 1) fx.message(s6, i % 2 === 0 ? 'assistant' : 'user', T(`09:${String(10 + i)}`), `six message ${i}`)

  // Story 5: ended thread with a manual PR link to the held PR.
  const s5 = dk(`story:${REPO}#5`, 'c1')
  fx.thread(s5, T('11:30'), { payload: { branch: 'story/5-held-pr', pullRequests: [{ repository: REPO, number: 40, source: 'manual' }] } })
  fx.run(s5, 1, 'completed', 'run-s5-1')
  fx.message(s5, 'assistant', T('11:30'), 'GOAL: land story 5\nWAITING ON MERGE acme/app#40')

  // Story 1: a thread whose worktree is gone, checked out elsewhere.
  const s1 = dk(`story:${REPO}#1`, 'd1')
  fx.thread(s1, T('11:00'), { payload: { branch: 'story/1-gone', worktreePath: GONE } })
  fx.run(s1, 1, 'completed', 'run-s1-1')
  fx.message(s1, 'assistant', T('11:00'), 'GOAL: story 1')

  // A thread of no story with a pending question.
  fx.thread('loose', T('11:45'), { payload: { branch: 'scratch' } })
  fx.run('loose', 1, 'running', 'run-loose-1')
  fx.message('loose', 'assistant', T('11:45'), 'asking')
  request('loose', 'node-loose', 'pending', T('11:44'), null)
  item('loose', 'user_input_request', 'running', 1, T('11:44'), { questions: [{ question: 'Proceed?' }] }, 'node-loose')

  // #2066: threads older than the 14-day window that the bridge's read still keeps, and one it drops. The agent reports what the bridge keeps.
  const OLD = '2026-09-01T10:00:00.000Z'
  const s8 = dk(`story:${REPO}#8`, 'f1')
  fx.thread(s8, OLD, { payload: { branch: 'story/8-old' } }) // an old dk. thread bound to a story
  fx.run(s8, 1, 'completed', 'run-s8-1')
  fx.message(s8, 'assistant', OLD, 'GOAL: story 8')
  fx.thread('old-open', OLD, { payload: { branch: 'scratch-old' } }) // an old open thread, read for the hand-settle pass
  fx.run('old-open', 1, 'completed', 'run-old-open-1')
  fx.message('old-open', 'assistant', OLD, 'old open')
  fx.thread('old-settled', OLD, { payload: { branch: 'scratch-settled', settledAt: OLD } }) // old and settled: the bridge drops it
  fx.message('old-settled', 'assistant', OLD, 'old settled')
  fx.thread('empty-updated', '', { payload: { branch: 'scratch-empty' } }) // an open thread with an empty updated_at
  fx.message('empty-updated', 'assistant', OLD, 'no updated_at')
  db.close()
  return fx
}

const t3Options = (dbPath: string) => ({
  dbPath,
  now: () => NOW,
  warn: () => undefined,
  pathExists: (path: string) => path !== GONE,
  worktreeHolder: () => '/elsewhere/wt-1',
})

// ---- the two sides ---------------------------------------------------------------------------------------------------------------

let clock = NOW

// ---- the four inputs the bridge feeds deriveRows (#2082) -----------------------------------------------------------------------

/** What a test adds to the shared fixtures: both sides read the same extras. */
interface Extras {
  /** Issues added to the graph. */
  issues?: GraphIssue[]
  /** Resolved marker refs, as `fetchGraphAsync` returns them. */
  markerRefs?: Record<string, 'OPEN' | 'CLOSED' | null>
  /** Branch heads the work read returns. */
  branches?: RepoWorkHeld['work']['branches']
  /** The text of `.github/docketship.yml`, served by the fake `gh`. */
  repoFile?: string
  /** Subject keys waiting in the shared start queue. */
  queue?: string[]
}

const graphWith = (extras: Extras): Graph => {
  const base = graph()
  const added = extras.issues ?? []
  // An added story lists under epic 7 the way the base stories do, so its row reads ready and not "no epic" or "not listed".
  const issues = base.issues.map((candidate) =>
    candidate.number !== 7 || candidate.subIssues === undefined
      ? candidate
      : {
          ...candidate,
          body: `${candidate.body}${added.map((a) => `- #${a.number}: Issue ${a.number}\n`).join('')}`,
          subIssues: { ...candidate.subIssues, nodes: [...candidate.subIssues.nodes, ...added.map((a) => subIssue(a.number))] },
        },
  )
  return { ...base, issues: [...issues, ...added], ...(extras.markerRefs === undefined ? {} : { markerRefs: extras.markerRefs }) }
}
const workWith = (extras: Extras): RepoWorkHeld => {
  const base = work()
  return { ...base, work: { ...base.work, branches: extras.branches ?? [] } }
}

/** A `gh` that answers the contents call with `extras.repoFile` and every other call with an empty object. */
const fakeGh = (extras: Extras): Pick<GitHubPort, 'run'> => ({
  async run(args) {
    if (args.some((arg) => arg.includes('.github/docketship.yml'))) {
      if (extras.repoFile === undefined) throw Object.assign(new Error('not found'), { stdout: 'HTTP/2 404 Not Found\r\n\r\n{}' })
      return { stdout: `HTTP/2 200 OK\r\netag: "f1"\r\n\r\n${extras.repoFile}`, stderr: '' }
    }
    return { stdout: '{}', stderr: '' }
  },
})
const appBroker: TokenBroker = { kind: 'app', tokenFor: async () => 'installation-token', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'installation-token', expiresAt: 1, cached: false }) }

const PROJECTS = [{ tracker: `github ${REPO}` }]
const EMPTY_LEDGER: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation: [] }
/** The ledger both sides read; a test sets it before running them (#2090). */
let ledgerNow: LedgerSnapshot = EMPTY_LEDGER
const queueBody = { op: 'start' as const }

const bridgeRows = async (dbPath: string, reviewedSha: (prKey: string) => string | null = reviewedShaOf, extras: Extras = {}): Promise<Row[]> => {
  const t3 = createT3Source(t3Options(dbPath)).snapshot()
  const github = createGithubSource({ graphs: () => [{ repo: REPO, graph: graphWith(extras) }], prWork: () => [workWith(extras).work], lint: lintOf, reviewedSha, now: () => clock }).snapshot()
  // The bridge reads the repo's file with its own reader (`readRepoFile`) and hands the policy to `createPolicySource`.
  const file = await readRepoFile(REPO, null, fakeGh(extras), 0)
  const policy: PolicySnapshot = createPolicySource({ projects: () => PROJECTS, repoFile: () => file.policy, warn: () => undefined }).snapshot()
  const derived = deriveRows({ github, t3, ledger: EMPTY_LEDGER, policy }, clock)
  const waiting = extras.queue ?? []
  const queue = { has: (key: string): boolean => waiting.includes(key), keys: (): string[] => [...waiting], total: waiting.length }
  return JSON.parse(JSON.stringify(decorateQueuedRows(derived.rows.filter((row) => !row.hidden), queue))) as Row[]
}

const servers: Server[] = []
const stops: Array<() => void> = []
const links: AgentLink[] = []
afterAll(async () => {
  for (const stop of stops) stop()
  for (const link of links) link.close()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const until = async <T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> => {
  const deadline = Date.now() + 5000
  for (;;) {
    const value = await read()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`condition not met; last value ${JSON.stringify(value).slice(0, 300)}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const startHub = async (dbPath: string, expectedThreads: number, extras: Extras | undefined = undefined) => {
  const state = createMemoryStateStore()
  let github: ReturnType<typeof createHubGithub>
  let policy: (() => PolicySnapshot) | undefined
  let startQueue: (() => Promise<string[]>) | undefined
  if (extras === undefined) {
    const picker = createPickerMirrorSource({ store: createStateStoreMirrorStore({ store: state }) })
    await picker.save(REPO, { etag: null, graph: graph() })
    await picker.saveWork(REPO, work())
    github = createHubGithub({ store: state, repos: [REPO] })
  } else {
    // The hub's own path: one backfill through the App token fills the mirror, the repo file and the branch heads.
    github = createHubGithub({
      store: state,
      repos: [REPO],
      gh: fakeGh(extras),
      broker: appBroker,
      readGraph: async () => ({ graph: graphWith(extras), cost: { total: 0, requests: 0, remaining: 0 } }),
      readWork: async () => workWith(extras),
    })
    await github.refreshRepo(REPO)
    policy = () => createPolicySource({ projects: () => PROJECTS, repoFile: github.repoFile, warn: () => undefined }).snapshot()
    // The bridge keeps the shared queue in the `start-queue` record set; the hub reads that set through a read-only view.
    const shared = createMemoryStateStore()
    await shared.putRecords('start-queue', Object.fromEntries((extras.queue ?? []).map((key, i) => [key, { key, body: queueBody, enqueuedAt: i, owner: 'bridge-1' }])))
    const view = readOnlyView(shared)
    startQueue = async () => queueKeysOf(await view.getAllRecords('start-queue'))
  }
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  links.push(link)
  const app = createHubApp({ token: TOKEN, version: '1', github, link, rows: { now: () => clock, ledger: () => ledgerNow, lint: lintOf, reviewedSha: reviewedShaOf, ...(policy === undefined ? {} : { policy }), ...(startQueue === undefined ? {} : { startQueue }) } })
  const { server, port, base } = await listenHub(app)
  servers.push(server)
  const { client } = fakeClient()
  const agent: Agent = createAgent({
    hubUrl: `ws://127.0.0.1:${port}/agent-link`,
    machineId: 'machine-1',
    agentVersion: '0.0.0-test',
    t3EnvironmentId: null,
    bootId: 'boot-1',
    reader: createT3ThreadReader(t3Options(dbPath)),
    commands: createT3Commands({ client, newId: () => 'generated-id', openThread: async () => undefined, environmentId: () => null }),
    createSocket: createWsSocketFactory(TOKEN),
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle) },
    log: () => undefined,
    pollIntervalMs: 0,
    reconnect: { baseMs: 20, maxMs: 50 },
  })
  stops.push(() => agent.stop())
  agent.start()
  await until(async () => ((await (await fetch(`${base}/api/threads?$limit=100`, { headers: auth })).json()) as { total: number }).total, (total) => total === expectedThreads)
  return { base }
}

const hubRows = async (base: string): Promise<Row[]> => {
  const res = await fetch(`${base}/api/rows?$limit=100`, { headers: auth })
  expect(res.status).toBe(200)
  const page = (await res.json()) as { total: number; data: Row[] }
  expect(page.total).toBeLessThan(100)
  // #2109: the hub serves page rows; this file compares the core fields, which the page fields only extend (the page fields are pinned in page-rows.test.ts).
  return page.data.map(({ key, kind, repo, title, url, state, presentation, annotations, hidden }) => ({ key, kind, repo, title, url, state, presentation, annotations, hidden }))
}

/**
 * Every named difference between the bridge's rows and the hub's. Each entry drops one field from both sides before the comparison, with the reason.
 * Without these entries the hub's rows equal the bridge's rows field for field.
 */
const ALLOWANCES: Array<{ name: string; reason: string; strip(row: Row): Row }> = [
  {
    name: 'decided',
    reason: 'STL-2: Row.decided (the state name and deciding table row) is for the row log; the hub row schema (RowSchema in packages/hub/src/schemas.ts) does not declare it, so GET /api/rows leaves it out.',
    strip: ({ decided: _decided, ...row }) => row,
  },
  {
    name: 'recommendationRead',
    reason: 'docketship#61 / #182: deriveRows leaves the text a card\'s model read takes in on Decision.recommendationRead; the hub\'s buildPageRows lays the pick over the card and drops it (`withPicks`), so the served rows never carry it.',
    strip: (row) => {
      const decision = row.presentation.decision
      if (decision?.recommendationRead === undefined) return row
      const { recommendationRead: _read, ...rest } = decision
      return { ...row, presentation: { ...row.presentation, decision: rest } }
    },
  },
]

const allowed = (rows: Row[]): Row[] => rows.map((row) => ALLOWANCES.reduce((current, allowance) => allowance.strip(current), row))

describe('hub rows equal the bridge rows (#2055)', () => {
  it('lists every row with the same fields as deriveRows over createT3Source and createGithubSource', async () => {
    clock = NOW
    const fx = buildSqlite()
    const expected = await bridgeRows(fx.dbPath)
    const threadCount = createT3Source(t3Options(fx.dbPath)).snapshot().threads.length
    const { base } = await startHub(fx.dbPath, threadCount)
    const actual = await hubRows(base)

    // The fixtures reach the states they are there to reach, so a dropped field has something to change.
    const byKey = new Map(expected.map((row) => [row.key, row]))
    expect(expected.length).toBeGreaterThanOrEqual(9)
    expect(byKey.get(`story:${REPO}#2`)?.state.kind).toBe('busy')
    expect(JSON.stringify(byKey.get(`story:${REPO}#3`))).toContain('Which table?')
    expect(JSON.stringify(byKey.get(`story:${REPO}#1`))).toContain('/nonexistent/wt-1')
    expect(JSON.stringify(byKey.get(`story:${REPO}#8`))).toContain('Related')
    // The reviewed sha reaches a row: without it the bridge's own rows differ.
    expect(await bridgeRows(fx.dbPath, () => null)).not.toEqual(expected)

    expect(actual.map((row) => row.key)).toEqual(expected.map((row) => row.key))
    for (const row of allowed(expected)) expect(allowed(actual).find((candidate) => candidate.key === row.key), row.key).toEqual(row)
    expect(allowed(actual)).toEqual(allowed(expected))
    fx.close()
  })

  it('reads a launch whose thread T3 deleted as listed on both sides, not failed: not-listed (#2090)', async () => {
    clock = NOW
    ledgerNow = { ...EMPTY_LEDGER, launches: [{ threadId: 'deleted-thr', subjectKey: `story:${REPO}#9`, kind: 'start', commandId: 'cmd-del', attempts: 1, branch: 'story/9', createdAt: '2026-11-05T09:00:00.000Z', attemptedAt: '2026-11-05T09:00:00.000Z', sentAt: null, step: 'worktree', errorCode: null, errorText: null, dismissedAt: null }] }
    try {
      const fx = buildSqlite()
      fx.thread('deleted-thr', T('09:01'), { deletedAt: T('09:30'), payload: { branch: 'story/9' } })
      const expected = await bridgeRows(fx.dbPath)
      const threadCount = createT3Source(t3Options(fx.dbPath)).snapshot().threads.length
      const { base } = await startHub(fx.dbPath, threadCount)
      const actual = await hubRows(base)
      expect(JSON.stringify(expected)).not.toContain('not-listed')
      expect(allowed(actual)).toEqual(allowed(expected))
      fx.close()
    } finally {
      ledgerNow = EMPTY_LEDGER
    }
  })

  it('moves a deferred story out of its section when the clock passes its day with no other change', async () => {
    clock = NOW
    const fx = buildSqlite()
    const threadCount = createT3Source(t3Options(fx.dbPath)).snapshot().threads.length
    const { base } = await startHub(fx.dbPath, threadCount)
    const key = `story:${REPO}#4`
    const sectionOf = (rows: Row[]): string | undefined => rows.find((row) => row.key === key)?.presentation.section
    const before = await hubRows(base)
    expect(sectionOf(before)).toBe('waiting')
    // The deferral ends at local midnight starting 2026-11-07.
    clock = new Date(2026, 10, 7, 0, 1)
    const after = await hubRows(base)
    expect(sectionOf(after)).not.toBe('waiting')
    expect(allowed(after)).toEqual(allowed(await bridgeRows(fx.dbPath)))
    fx.close()
  })

  describe('the four inputs the bridge feeds deriveRows (#2082)', () => {
    const story = (number: number, change: Partial<GraphIssue> = {}): GraphIssue => under(number, 7, { createdAt: '2026-10-01T00:00:00Z', ...change })
    /** Runs both sides over `extras` and compares every row; returns the bridge's rows so a test can show the input reached them. */
    const bothSides = async (extras: Extras): Promise<{ expected: Row[]; actual: Row[] }> => {
      clock = NOW
      const fx = buildSqlite()
      const expected = await bridgeRows(fx.dbPath, reviewedShaOf, extras)
      const threadCount = createT3Source(t3Options(fx.dbPath)).snapshot().threads.length
      const { base } = await startHub(fx.dbPath, threadCount, extras)
      const actual = await hubRows(base)
      expect(actual.map((row) => row.key)).toEqual(expected.map((row) => row.key))
      expect(allowed(actual)).toEqual(allowed(expected))
      fx.close()
      return { expected, actual }
    }
    const rowOf = (rows: Row[], number: number): Row | undefined => rows.find((row) => row.key === `story:${REPO}#${number}`)

    it('holds the same stories on both sides when the repo file carries a domain/* hold', async () => {
      const repoFile = 'holds:\n  - labels: ["domain/*"]\n    waiting_on: a domain review\n'
      const extras: Extras = { issues: [story(20, { labels: ['story', 'approved', 'domain/billing'] }), story(21)], repoFile }
      const { expected, actual } = await bothSides(extras)
      // Without the file the held story is ready; with it the bridge holds it, and so does the hub.
      const without = await bridgeRows(buildSqlite().dbPath, reviewedShaOf, { ...extras, repoFile: undefined })
      expect(rowOf(without, 20)?.state).not.toEqual(rowOf(expected, 20)?.state)
      expect(rowOf(actual, 20)?.state).toEqual(rowOf(expected, 20)?.state)
      expect(rowOf(actual, 21)?.state).toEqual(rowOf(expected, 21)?.state)
    })

    it('reads a story blocked by an open blockedBy ref and by an open marker ref on both sides', async () => {
      const extras: Extras = {
        issues: [
          story(20, { blockedBy: { total: 1, nodes: [{ number: 3, state: 'OPEN', stateReason: null, repository: null }] } }),
          story(21, { body: marker({ status: 'blocked', reason: 'WAITING ON other/repo#5', refs: ['other/repo#5'] }) }),
        ],
        markerRefs: { 'other/repo#5': 'OPEN' },
      }
      const { expected, actual } = await bothSides(extras)
      expect(JSON.stringify(rowOf(expected, 20)?.state)).toContain('blocked')
      expect(JSON.stringify(rowOf(expected, 21)?.state)).toContain('blocked')
      expect(rowOf(actual, 20)?.state).toEqual(rowOf(expected, 20)?.state)
      expect(rowOf(actual, 21)?.state).toEqual(rowOf(expected, 21)?.state)
    })

    it('adds start-now to ready rows on both sides, and reads a queued press as Queued', async () => {
      const extras: Extras = { issues: [story(20), story(21)], queue: [`story:${REPO}#21`] }
      const { expected, actual } = await bothSides(extras)
      const ops = (row: Row | undefined): string[] => row?.presentation.actions.map((action) => action.op) ?? []
      expect(ops(rowOf(expected, 20))).toContain('start-now')
      expect(ops(rowOf(actual, 20))).toContain('start-now')
      expect(rowOf(actual, 21)?.presentation.label).toMatch(/^Queued/)
    })

    it('derives the env row from a branch head on both sides', async () => {
      const extras: Extras = { branches: [{ name: 'develop', sha: 'b'.repeat(40), checks: 'failure' }] }
      const { expected, actual } = await bothSides(extras)
      expect(expected.some((row) => row.kind === 'env')).toBe(true)
      expect(actual.filter((row) => row.kind === 'env')).toEqual(expected.filter((row) => row.kind === 'env'))
    })
  })
})
