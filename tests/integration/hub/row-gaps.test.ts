// docketship#2161: the hub fills a row's threadUrl, lagging, unreadable and fixNote from its own sources: the agent's hello, the GitHub layer's per-repo failures, and the shared ledger and
// autostart allowlist. No test spawns `gh` or reaches the network; the GitHub reads, the clock and the agent socket are injected.
import type { Server } from 'node:http'
import type { ThreadSchema } from '@docketship/contracts'
import { WebSocket } from 'ws'
import type { z } from 'zod'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore, type RowsOptions } from '../../../packages/hub/src/index.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorMeta, MirrorPr } from '../../../src/github-mirror/types.js'
import { deriveRows } from '../../../src/core/derive.js'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { fixNoteText } from '../../../packages/contracts/src/index.ts'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const NOW = new Date('2026-11-05T12:00:00.000Z')
const auth = { Authorization: `Bearer ${TOKEN}` }
const ENVIRONMENT = '11111111-2222-4333-8444-555555555555'
const iso = (text: string): string => new Date(text).toISOString()
const b64 = (text: string): string => Buffer.from(text).toString('base64url')
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'tok', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'tok', expiresAt: Date.UTC(2030, 0, 1), cached: false }) }

const story = (number: number): MirrorIssue => ({ number, title: `Story ${number}`, state: 'open', stateReason: null, body: `About ${number}.\n\n## Done when\n- [ ] it works (${number})\n`, url: `https://github.com/${REPO}/issues/${number}`, updatedAt: '2026-11-04T08:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }], comments: [] })
const redPr: MirrorPr = { number: 40, title: 'feat: red', state: 'open', draft: false, baseRef: 'develop', headRef: 'story/9-other-40', headSha: 'a'.repeat(40), updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'failure' } as unknown as MirrorPr
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
const STORY_8 = `story:${REPO}#8`
const PR_40 = `pr:${REPO}#40`
const THREAD_ID = `dk.${b64(STORY_8)}.0001`
const agentThread: z.infer<typeof ThreadSchema> = {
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
  messages: [{ id: 'm1', role: 'user', createdAt: iso('2026-11-05T11:00:10Z'), text: 'Work story 8', streaming: false, createdBy: null }],
  openUserInput: null,
  subagents: [],
  scheduledTasks: [],
  modelSelection: null,
}

const servers: Server[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

interface Setup {
  rows?: RowsOptions
  /** While `read` is true the backfill's GitHub reads throw `message`. */
  failing?: { read: boolean; message: string }
  /** The hub runs its fix path (`allowCommands`). Default false. */
  allowCommands?: boolean
  /** A settled thread on the red PR row, held by a machine whose agent is up (`live`) or gone (`stale`). */
  prThread?: 'live' | 'stale'
}

const hub = async (setup: Setup = {}) => {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  await mirror.saveIssues(REPO, [story(7), story(8)], [7, 8], [])
  await mirror.savePrs(REPO, [redPr], [40], [])
  await mirror.saveMeta(REPO, META)
  const failing = setup.failing ?? { read: false, message: '' }
  const github = createHubGithub({
    store: state,
    repos: [REPO],
    gh: { run: async () => ({ stdout: '{}', stderr: '' }) },
    broker,
    cooldownMs: 0,
    readGraph: async (repo) => {
      if (failing.read) throw new Error(failing.message)
      return { graph: { repo, defaultBranch: 'develop', issues: [] }, cost: { total: 1, requests: 1, remaining: 4999, resetAt: '2026-11-05T13:00:00Z' } }
    },
    readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
  })
  const threadStore = createMemoryThreadStore()
  await threadStore.replace('beta', { bootId: 'b1', lastSeq: 1, stale: false, threads: [agentThread] })
  if (setup.prThread !== undefined) {
    const settled = { ...agentThread, threadId: `dk.${b64(PR_40)}.0001`, settledAt: null, updatedAt: iso('2026-11-05T11:00:40Z'), runs: [{ status: 'completed' as const, ordinal: 1, requestedAt: iso('2026-11-05T11:00:30Z'), runId: 'run-2' }] }
    await threadStore.replace('alpha', { bootId: 'bj', lastSeq: 1, stale: setup.prThread === 'stale', threads: [settled] })
  }
  const link = createAgentLink({ store: threadStore, timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  // The PR row's thread ended silent past the nudge cap (`missing`, unsettled), the one busy state `pickFixes` still reads as a Fix candidate; the thread id is the one the machine holds.
  const derive: typeof deriveRows = (sources, at, cache) => {
    const derived = deriveRows(sources, at, cache)
    return { ...derived, rows: derived.rows.map((row) => (row.key !== PR_40 || setup.prThread === undefined ? row : { ...row, state: { kind: 'busy' as const, facts: row.state.facts, work: { kind: 'ended' as const, thread: { threadId: `dk.${b64(PR_40)}.0001`, createdAt: iso('2026-11-05T11:00:00Z') }, ending: { kind: 'missing' as const }, draining: false } } })) }
  }
  const app = createHubApp({ token: TOKEN, version: '1', github, link, allowCommands: setup.allowCommands === true, rows: { now: () => NOW, derive, ...setup.rows } })
  const { server, base, port } = await listenHub(app)
  servers.push(server)
  const hello = async (t3EnvironmentId: string | null, machineId = 'beta'): Promise<void> => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: auth })
    sockets.push(socket)
    await new Promise((resolve) => socket.once('open', resolve))
    socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId, agentVersion: '0', t3EnvironmentId, bootId: machineId === 'beta' ? 'b1' : 'bj', lastSeq: 1 }))
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return { base, github, hello, failing }
}

const rowOf = async (base: string, key: string): Promise<PageRow> => {
  const res = await fetch(`${base}/api/rows?$limit=100`, { headers: auth })
  expect(res.status).toBe(200)
  const row = ((await res.json()) as { data: PageRow[] }).data.find((candidate) => candidate.key === key)
  expect(row, key).toBeDefined()
  return row as PageRow
}

describe('hub row gaps (docketship#2161)', () => {
  it('builds threadUrl from the T3 environment id in the hello of the machine that holds the thread', async () => {
    const { base, hello } = await hub()
    expect((await rowOf(base, STORY_8)).threadUrl).toBeNull()
    await hello(ENVIRONMENT)
    expect((await rowOf(base, STORY_8)).threadUrl).toBe(`t3code://threads/${ENVIRONMENT}/${THREAD_ID}`)
  })

  it('leaves threadUrl null when the machine reported no T3 environment id', async () => {
    const { base, hello } = await hub()
    await hello(null)
    expect((await rowOf(base, STORY_8)).threadUrl).toBeNull()
  })

  it('marks every row of a repo whose last read failed as unreadable with the error, and clears it after a good read', async () => {
    const { base, github, failing } = await hub()
    failing.read = true
    failing.message = 'GitHub answered 502'
    await expect(github.refreshRepo(REPO, { whole: true })).rejects.toThrow()
    expect(await rowOf(base, STORY_8)).toMatchObject({ unreadable: 'GitHub answered 502', lagging: false })
    failing.read = false
    await github.refreshRepo(REPO, { whole: true })
    // The good read in this setup writes an empty graph, so the rows are gone; no row may carry the old error.
    const res = await fetch(`${base}/api/rows?$limit=100`, { headers: auth })
    expect(((await res.json()) as { data: PageRow[] }).data.filter((row) => row.unreadable !== null)).toEqual([])
    expect(github.unreadableRepos().size).toBe(0)
  })

  it('marks every row of a rate-limited repo as lagging and not unreadable', async () => {
    const { base, github, failing } = await hub()
    failing.read = true
    failing.message = 'gh: API rate limit exceeded'
    await expect(github.refreshRepo(REPO, { whole: true })).rejects.toThrow()
    expect(await rowOf(base, STORY_8)).toMatchObject({ lagging: true, unreadable: null })
  })

  it('words the fix note of a red PR in a repo with no autostart from the hub policy, and none on a row that is not red', async () => {
    const { base, hello } = await hub({ allowCommands: true, rows: { policy: () => ({ repos: {} }) } })
    await hello(ENVIRONMENT)
    expect(fixNoteText((await rowOf(base, PR_40)).fixNote ?? '')).toBe('autostart off for this repo')
    expect((await rowOf(base, STORY_8)).fixNote).toBeNull()
  })

  it('words no fix note when the hub holds no policy, since it cannot say autostart is off', async () => {
    const { base, hello } = await hub({ allowCommands: true })
    await hello(ENVIRONMENT)
    expect((await rowOf(base, PR_40)).fixNote).toBeNull()
  })

  it('words no note for a red PR the bridge would launch a Fix on, since the thread cap and hourly budget live on a bridge', async () => {
    const { base, hello } = await hub({ allowCommands: true, rows: { policy: () => ({ repos: {} }), autostartRepos: () => [REPO] } })
    await hello(ENVIRONMENT)
    expect((await rowOf(base, PR_40)).fixNote).toBeNull()
  })

  it('words no fix note while no agent is connected, as the bridge words none when T3 is unreachable', async () => {
    const { base } = await hub({ allowCommands: true, rows: { policy: () => ({ repos: {} }) } })
    expect((await rowOf(base, PR_40)).fixNote).toBeNull()
  })

  it('words no fix note when the hub runs without allowCommands, as the bridge words none with no fix launcher', async () => {
    const { base, hello } = await hub({ rows: { policy: () => ({ repos: {} }) } })
    await hello(ENVIRONMENT)
    expect((await rowOf(base, PR_40)).fixNote).toBeNull()
  })

  it('words a note for a red PR row whose thread machine is connected, and none when that machine is gone (the rows the hub reads as unreachable)', async () => {
    const live = await hub({ allowCommands: true, prThread: 'live', rows: { policy: () => ({ repos: {} }) } })
    await live.hello(ENVIRONMENT)
    await live.hello(ENVIRONMENT, 'alpha')
    expect(fixNoteText((await rowOf(live.base, PR_40)).fixNote ?? '')).toBe('autostart off for this repo')
    const gone = await hub({ allowCommands: true, prThread: 'stale', rows: { policy: () => ({ repos: {} }) } })
    await gone.hello(ENVIRONMENT)
    expect((await rowOf(gone.base, PR_40)).fixNote).toBeNull()
  })

  it('names the unreadable error on one line, as the bridge does', async () => {
    const { base, github, failing } = await hub()
    failing.read = true
    failing.message = 'GitHub answered 502\n  Bad Gateway\nGitHub answered 502\n'
    await expect(github.refreshRepo(REPO, { whole: true })).rejects.toThrow()
    expect((await rowOf(base, STORY_8)).unreadable).toBe('GitHub answered 502 (2 times)')
  })

  it('lets an injected fixNotes win over the hub-derived note', async () => {
    const { base } = await hub({ rows: { policy: () => ({ repos: {} }), fixNotes: () => new Map([[PR_40, 'bridge full 3 of 3']]) } })
    expect(fixNoteText((await rowOf(base, PR_40)).fixNote ?? '')).toBe('bridge full 3 of 3')
  })
})
