// docketship#5438: a red PR row in a repo with autostart and no thread either has a Fix launched or carries a Fix note naming the first condition that held it.
// The hub's notes read the launch runner's own slot limits (`fixSlots`), so a usage hold, a pause, a spent hourly budget or a full thread cap shows on the row.
// No test spawns `gh` or reaches T3; the `gh` runner is injected and the agent is a socket that only says hello.
import type { Server } from 'node:http'
import { WebSocket } from 'ws'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { DEFAULT_REPO_POLICY, type AutomationRecord } from '../../../src/core/model.js'
import { classifyFixNote } from '../../../src/core/red-card.js'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorMeta, MirrorPr } from '../../../src/github-mirror/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { fixNoteText } from '../../../packages/contracts/src/index.ts'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const NOW = new Date('2026-12-05T12:00:00.000Z')
const auth = { Authorization: `Bearer ${TOKEN}` }
const SHA = 'a'.repeat(40)
const PR_40 = `pr:${REPO}#40`
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'tok', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'tok', expiresAt: Date.UTC(2030, 0, 1), cached: false }) }
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }

const ext = (over: Record<string, unknown>): Record<string, unknown> => ({ url: `https://github.com/${REPO}/pull/40`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: ['src/a.ts'], filesTruncated: false, ...over })
const pr = (over: Partial<MirrorPr> & { ext: Record<string, unknown> }): MirrorPr => ({
  number: 40, title: 'fix: red', state: 'open', draft: false, baseRef: 'develop', headRef: 'fix/red-40', headSha: SHA, updatedAt: '2026-12-05T09:00:00Z', labels: [], checks: 'failure', ...over,
})
const failing = (...names: string[]): Record<string, unknown> => ({ failingCheckContexts: names.map((name) => ({ name, conclusion: 'failure', state: null })) })

/** The three red-row shapes of docketship#5438: a conflict with `needs-review`, hygiene alone, and `done-when` with `moscow-review`. */
const SHAPES: Array<{ name: string; pr: MirrorPr }> = [
  { name: 'a hygiene-only row', pr: pr({ ext: ext(failing('hygiene')) }) },
  { name: 'a done-when plus moscow-review row', pr: pr({ ext: ext(failing('docketship/done-when', 'moscow-review')) }) },
  { name: 'a conflict row with the needs-review label', pr: pr({ checks: 'success', labels: [{ name: 'needs-review' }], ext: ext({ mergeable: 'CONFLICTING' }) }) },
]

interface Slots { maxThreads: number; slotBudget: number | null; hold: string | null }
const OPEN: Slots = { maxThreads: 6, slotBudget: null, hold: null }
const USAGE_HOLD = 'Starts wait: every Claude account is at or over the 70% weekly launch cap or has no current reading'

const servers: Server[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

/** A hub on its fix path (the policy's `fix.skip_checks` leaves `hygiene` out, as a repo that gives hygiene one Fix does) with one connected agent, one red PR with no thread and no Fix record, and `slots` as the launch runner's limits. */
async function hub(red: MirrorPr, slots: Slots | undefined): Promise<string> {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  await mirror.savePrs(REPO, [red], [40], [])
  await mirror.saveMeta(REPO, META)
  const github = createHubGithub({
    store: state,
    repos: [REPO],
    gh: { run: async () => ({ stdout: '{}', stderr: '' }) },
    broker,
    cooldownMs: 0,
    readGraph: async (repo) => ({ graph: { repo, defaultBranch: 'develop', issues: [] }, cost: { total: 1, requests: 1, remaining: 4999, resetAt: '2026-12-05T13:00:00.000Z' } }),
    readWork: async (repo) => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
  })
  const threadStore = createMemoryThreadStore()
  await threadStore.replace('beta', { bootId: 'b1', lastSeq: 1, stale: false, threads: [] })
  const link = createAgentLink({ store: threadStore, timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const automation: AutomationRecord[] = []
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    github,
    link,
    allowCommands: true,
    rows: {
      now: () => NOW,
      ledger: () => ({ launches: [], snoozes: [], automation, adopted: {} }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart: { max: 2, labels: ['approved'] }, fixSkipChecks: [] } } }) as never,
      ...(slots === undefined ? {} : { fixSlots: () => slots }),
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

describe.each(SHAPES)('$name in a repo with autostart and no thread', ({ pr: red }) => {
  it('is red on checks or a conflict alone, so a Fix can clear it', async () => {
    const row = await prRow(await hub(red, OPEN))
    expect(row.state.facts).toMatchObject({ kind: 'red' })
    expect((row.state.facts as { why: string[] }).why.every((why) => why === 'checks' || why === 'conflict')).toBe(true)
    expect(row.state).toMatchObject({ kind: 'idle' })
  })

  it('carries no note while the launch runner has a slot, since its Fix launches on the next tick', async () => {
    expect((await prRow(await hub(red, OPEN))).fixNote).toBeNull()
  })

  it('names the usage hold that keeps the launch runner from starting its Fix', async () => {
    const row = await prRow(await hub(red, { maxThreads: 6, slotBudget: 0, hold: USAGE_HOLD }))
    expect(fixNoteText(row.fixNote ?? '')).toBe(USAGE_HOLD)
    expect(classifyFixNote(row.fixNote).kind).toBe('bridge-wait')
  })

  it('names a spent hourly budget', async () => {
    expect(fixNoteText((await prRow(await hub(red, { maxThreads: 6, slotBudget: 0, hold: null }))).fixNote ?? '')).toBe('autostart hourly budget spent')
  })

  it('names a full thread cap', async () => {
    expect(fixNoteText((await prRow(await hub(red, { maxThreads: 0, slotBudget: null, hold: null }))).fixNote ?? '')).toBe('bridge full 0 of 0')
  })
})

describe('a hub with no launch settings', () => {
  it('keeps the note-free row it read before fixSlots existed', async () => {
    expect((await prRow(await hub(SHAPES[0]!.pr, undefined))).fixNote).toBeNull()
  })
})
