// docketship#4832: a merge hold stops the escalated Fix and its relaunch, so no Fix thread can clear the red PR. The row's Fix note says so over `GET /api/rows`, and `fix-clear` counts the row as gated.
// No test spawns `gh` or reaches T3; the `gh` merge read is injected and the agent is a socket that only says hello.
import type { Server } from 'node:http'
import type { ThreadSchema } from '@docketship/contracts'
import { WebSocket } from 'ws'
import type { z } from 'zod'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type LaunchRecord, type RepoPolicy } from '../../../src/core/model.js'
import { classifyFixNote } from '../../../src/core/red-card.js'
import { runFixClear } from '../../../src/cli/commands/fix-clear-cli.js'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorMeta, MirrorPr } from '../../../src/github-mirror/types.js'
import { threadIdFor } from '../../../src/launch/ids.js'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { fixNoteText } from '../../../packages/contracts/src/index.ts'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const NOW = new Date('2026-11-29T12:00:00.000Z')
const auth = { Authorization: `Bearer ${TOKEN}` }
const SHA = 'a'.repeat(40)
const PR_40 = `pr:${REPO}#40`
const UUID = (n: number) => `cccccccc-cccc-4ccc-8ccc-${String(n).padStart(12, '0')}`
const at = (time: string): string => `2026-11-29T${time}.000Z`
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'tok', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'tok', expiresAt: Date.UTC(2030, 0, 1), cached: false }) }

const redPr: MirrorPr = {
  number: 40, title: 'feat: red', state: 'open', draft: false, baseRef: 'develop', headRef: 'story/red-40', headSha: SHA, updatedAt: '2026-11-29T09:00:00Z', labels: [], checks: 'failure',
  ext: { url: `https://github.com/${REPO}/pull/40`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: ['db/migrations/001.sql'], filesTruncated: false },
}
const STORY: MirrorIssue = {
  number: 30, title: 'Story 30', state: 'open', stateReason: null, body: 'About 30.\n\n## Done when\n- [ ] it works\n', url: `https://github.com/${REPO}/issues/30`,
  updatedAt: '2026-11-29T08:00:00Z', createdAt: '2026-11-20T08:00:00Z', labels: [{ name: 'approved' }], comments: [],
}
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
const HOLD: RepoPolicy['mergeHold'] = { hold: [], holdPaths: ['db/**'], labels: [] }
const LIFTED: RepoPolicy['mergeHold'] = { hold: [], holdPaths: [], labels: [] }
const NOTE = 'merge hold (touches db/**): the escalated Fix goes out once the hold lifts'

const record = (rule: AutomationRecord['rule'], time: string, value: string | null = null): AutomationRecord => ({ threadId: PR_40, rule, key: SHA, value, at: at(time) })
/** The first Fix, its relaunch on the same head, then the escalated Fix, which writes no `fix` record of its own. */
const ATTEMPTS = [record('fix', '09:00:00'), record('fix-rerun', '09:20:00'), record('fix-relaunch', '10:00:00'), record('fix', '10:00:00')]
const ESCALATED = record('fix-escalated', '10:40:00')

/** The escalated Fix's launch, sent 80 minutes before `NOW`, whose thread T3 never listed. */
const LOST_LAUNCH: LaunchRecord = {
  threadId: threadIdFor(PR_40, UUID(9)), subjectKey: PR_40 as LaunchRecord['subjectKey'], kind: 'fix', commandId: UUID(90), attempts: 1, branch: null, args: {},
  createdAt: at('10:40:00'), attemptedAt: at('10:40:00'), sentAt: at('10:40:00'), step: 'thread', errorCode: null, errorText: null, dismissedAt: null,
}

type Thread = z.infer<typeof ThreadSchema>
/** A Fix thread on PR 40 that settled with no push. */
const settledFix = (n: number, createdAt: string): Thread => ({
  threadId: threadIdFor(PR_40, UUID(n)),
  title: 'Fix PR 40',
  projectId: 'p1',
  createdAt: at(createdAt),
  updatedAt: at(createdAt),
  settledAt: at(createdAt),
  archivedAt: null,
  deletedAt: null,
  branch: 'story/red-40',
  worktreePath: '/tmp/wt',
  parentThreadId: null,
  runs: [{ status: 'completed', ordinal: 1, requestedAt: at(createdAt), runId: `run-${n}` }],
  messages: [{ id: `m-${n}`, role: 'assistant', createdAt: at(createdAt), text: 'Nothing to fix here.\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________', streaming: false, createdBy: null }],
  openUserInput: null,
  subagents: [],
  scheduledTasks: [],
  modelSelection: null,
})

const servers: Server[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

interface World {
  mergeHold: RepoPolicy['mergeHold']
  automation: AutomationRecord[]
  launches?: LaunchRecord[]
  threads?: Thread[]
  /** The red PR closes story #30, an open story with no epic, which the Fix scan reads as held. */
  closesStory?: boolean
}

/** A hub on its fix path with one connected agent, the red PR and `world`'s ledger and merge hold. */
async function hub(world: World): Promise<string> {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  const closes = world.closesStory === true
  await mirror.savePrs(REPO, [closes ? { ...redPr, ext: { ...redPr.ext, closingIssues: [30] } } : redPr], [40], [])
  if (closes) await mirror.saveIssues(REPO, [STORY], [30], [])
  await mirror.saveMeta(REPO, META)
  const github = createHubGithub({
    store: state,
    repos: [REPO],
    gh: { run: async () => ({ stdout: '{}', stderr: '' }) },
    broker,
    cooldownMs: 0,
    readGraph: async (repo) => ({ graph: { repo, defaultBranch: 'develop', issues: [] }, cost: { total: 1, requests: 1, remaining: 4999, resetAt: at('13:00:00') } }),
    readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
  })
  const threadStore = createMemoryThreadStore()
  await threadStore.replace('beta', { bootId: 'b1', lastSeq: 1, stale: false, threads: world.threads ?? [] })
  const link = createAgentLink({ store: threadStore, timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    github,
    link,
    allowCommands: true,
    rows: {
      now: () => NOW,
      ledger: () => ({ launches: world.launches ?? [], snoozes: [], automation: world.automation, adopted: {} }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart: { max: 2, labels: ['approved'] }, mergeHold: world.mergeHold } } }) as never,
    },
  })
  const { server, base, port } = await listenHub(app)
  servers.push(server)
  const socket = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: auth })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: null, bootId: 'b1', lastSeq: 1 }))
  await expect.poll(() => link.connected()).toContain('beta')
  return base
}

async function prRow(base: string): Promise<PageRow> {
  const res = await fetch(`${base}/api/rows?$limit=100`, { headers: auth })
  expect(res.status).toBe(200)
  const row = ((await res.json()) as { data: PageRow[] }).data.find((candidate) => candidate.key === PR_40)
  expect(row, PR_40).toBeDefined()
  return row as PageRow
}

async function fixClear(base: string): Promise<{ code: number; out: string }> {
  let out = ''
  const code = await runFixClear([REPO], { hub: { url: base, token: TOKEN }, gh: { runSync: () => ({ stdout: '[]', stderr: '' }) }, out: (text) => void (out += text), err: (text) => void (out += text), now: () => NOW })
  return { code, out }
}

describe('an escalated Fix relaunch a merge hold stops', () => {
  const world = (mergeHold: RepoPolicy['mergeHold']): World => ({ mergeHold, automation: [...ATTEMPTS, ESCALATED], launches: [LOST_LAUNCH] })

  it('reads a merge-held Fix note on the red row, and fix-clear counts the row as gated', async () => {
    const base = await hub(world(HOLD))
    const row = await prRow(base)
    expect(row.state).toMatchObject({ kind: 'busy', work: { kind: 'failed', why: 'not-listed' } })
    expect(row.presentation).toMatchObject({ section: 'needs-you', need: 'fix' })
    expect(fixNoteText(row.fixNote ?? '')).toBe(NOTE)
    expect(classifyFixNote(row.fixNote).kind).toBe('merge-held')
    const cleared = await fixClear(base)
    expect(cleared.out).toContain('Fix rows a Fix thread can clear: 0\n')
    expect(cleared.out).toContain('Fix rows gated on a person or the launch cap, not counted: 1\n')
    expect(cleared.code).toBe(0)
  })

  /** The card names the hold, offers the owner's press without picking it, and states no recommendation. */
  const expectHeldCard = (row: PageRow): void => {
    const card = row.presentation.decision
    expect(card?.question).toContain('merge hold')
    expect(card?.why).toContain('touches db/**')
    expect(card?.options.map((option) => option.op)).toContain('retry')
    expect(card?.pick).toBeUndefined()
    expect(card?.recommendation).toBeUndefined()
  }

  it('has a card that names the merge hold and does not pick Retry', async () => {
    const row = await prRow(await hub(world(HOLD)))
    expectHeldCard(row)
    expect(row.presentation.decision?.why).toContain('only once the hold lifts')
  })

  it('names the merge hold on the card when the Fix launch cap holds the relaunch too, and does not say a lifted hold is enough', async () => {
    const earlier = ['b', 'c'].map((head, n): AutomationRecord => ({ threadId: PR_40, rule: 'fix', key: head.repeat(40), value: null, at: at(`0${7 + n}:00:00`) }))
    const row = await prRow(await hub({ ...world(HOLD), automation: [...earlier, ...ATTEMPTS, ESCALATED] }))
    expect(fixNoteText(row.fixNote ?? '')).toBe('3 Fix launches spent')
    expectHeldCard(row)
    expect(row.presentation.decision?.why).toContain('3 Fix launches spent')
    expect(row.presentation.decision?.why).not.toContain('only once the hold lifts')
  })

  it('names the merge hold on the card when the closing story holds the relaunch too', async () => {
    const row = await prRow(await hub({ ...world(HOLD), closesStory: true }))
    expect(fixNoteText(row.fixNote ?? '')).toBe('story #30 held')
    expectHeldCard(row)
    expect(row.presentation.decision?.why).toContain('story #30 held')
    expect(row.presentation.decision?.why).not.toContain('only once the hold lifts')
  })

  it('keeps the failed-start card, which picks Retry, once the hold lifts', async () => {
    const row = await prRow(await hub(world(LIFTED)))
    expect(row.presentation.decision?.question).toBe('The start failed (T3 did not list the new thread in time): try again?')
    expect(row.presentation.decision?.pick).toBe('retry')
    expect(row.presentation.decision?.recommendation).toMatch(/^Retry\./)
  })

  it('reads no merge-hold note once the hold lifts, and fix-clear counts the row', async () => {
    const base = await hub(world(LIFTED))
    const row = await prRow(base)
    expect(classifyFixNote(row.fixNote).kind).not.toBe('merge-held')
    const cleared = await fixClear(base)
    expect(cleared.out).toContain('Fix rows a Fix thread can clear: 1\n')
    expect(cleared.code).toBe(1)
  })
})

describe('an escalated Fix a merge hold stops before its first launch', () => {
  const world = (mergeHold: RepoPolicy['mergeHold']): World => ({ mergeHold, automation: ATTEMPTS, threads: [settledFix(1, '09:00:30'), settledFix(2, '10:00:30')] })

  it('reads the merge-held note in place of the no-push ending, and fix-clear counts the row as gated', async () => {
    const base = await hub(world(HOLD))
    const row = await prRow(base)
    expect(row.presentation).toMatchObject({ section: 'needs-you', need: 'fix' })
    expect(fixNoteText(row.fixNote ?? '')).toBe(NOTE)
    expect(classifyFixNote(row.fixNote).kind).toBe('merge-held')
    // The owner can still start a Fix by hand; the card offers it without picking it.
    expect(row.presentation.decision?.question).toContain('A merge hold stops the escalated Fix')
    expect(row.presentation.decision?.options.map((option) => option.op)).toEqual(['fix', 'close-pr'])
    expect(row.presentation.decision?.pick).toBeUndefined()
    const cleared = await fixClear(base)
    expect(cleared.out).toContain('Fix rows a Fix thread can clear: 0\n')
    expect(cleared.out).toContain('Fix rows gated on a person or the launch cap, not counted: 1\n')
  })

  it('keeps the no-push ending note when no hold applies', async () => {
    const base = await hub(world(LIFTED))
    const row = await prRow(base)
    expect(classifyFixNote(row.fixNote).kind).toBe('no-push')
    expect((await fixClear(base)).out).toContain('Fix rows a Fix thread can clear: 1\n')
  })
})
