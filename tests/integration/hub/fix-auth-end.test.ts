// docketship#5521: a red PR whose last thread ended `errored` on "Claude could not authenticate" (13 red PRs of one repo on 2026-12-07) sat in the Fix section with no note, and `fix-clear` counted it
// as a row a Fix thread can clear. The row's Fix note now names the sign-in failure and the `claude auth login` step, automation starts no Fix on it, and `fix-clear` counts the row as gated.
// No test spawns `gh` or reaches T3; the `gh` merge read is injected and the agent is a socket that only says hello.
import type { Server } from 'node:http'
import type { ThreadSchema } from '@docketship/contracts'
import { WebSocket } from 'ws'
import type { z } from 'zod'
import { afterAll, describe, expect, it } from 'vitest'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { DEFAULT_REPO_POLICY, type AutomationRecord } from '../../../src/core/model.js'
import { classifyFixNote } from '../../../src/core/red-card.js'
import { runFixClear } from '../../../src/cli/commands/fix-clear-cli.js'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorMeta, MirrorPr } from '../../../src/github-mirror/types.js'
import { threadIdFor } from '../../../src/launch/ids.js'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { prSnapshot, threadFacts } from '../../helpers/row-feed.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const NOW = new Date('2026-11-29T12:00:00.000Z')
const AUTH_ERROR = "Claude could not authenticate. For subscription login, run `claude auth login` on this environment's machine, then retry."
const auth = { Authorization: `Bearer ${TOKEN}` }
const SHA = 'a'.repeat(40)
const PR_40 = `pr:${REPO}#40`
const UUID = (n: number) => `cccccccc-cccc-4ccc-8ccc-${String(n).padStart(12, '0')}`
const at = (time: string): string => `2026-11-29T${time}.000Z`
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'tok', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'tok', expiresAt: Date.UTC(2030, 0, 1), cached: false }) }

const redPr: MirrorPr = {
  number: 40, title: 'feat: red', state: 'open', draft: false, baseRef: 'develop', headRef: 'story/red-40', headSha: SHA, updatedAt: '2026-11-29T09:00:00Z', labels: [], checks: 'failure',
  ext: { url: `https://github.com/${REPO}/pull/40`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: ['src/a.ts'], filesTruncated: false },
}
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }

/** The first Fix on the head, sent at 11:00. */
const FIX: AutomationRecord = { threadId: PR_40, rule: 'fix', key: SHA, value: null, at: at('11:00:00') }

type Thread = z.infer<typeof ThreadSchema>
/** The Fix thread on PR 40, whose one run failed with `error`. */
const erroredFix = (error: string): Thread => ({
  threadId: threadIdFor(PR_40, UUID(1)),
  title: 'Fix PR 40',
  projectId: 'p1',
  createdAt: at('11:00:30'),
  updatedAt: at('11:05:00'),
  settledAt: null,
  archivedAt: null,
  deletedAt: null,
  branch: 'story/red-40',
  worktreePath: '/tmp/wt',
  parentThreadId: null,
  runs: [{ status: 'failed', ordinal: 1, requestedAt: at('11:00:30'), runId: 'run-1', error }],
  messages: [],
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

/** A hub on its fix path with one connected agent, the red PR, its Fix record and the one thread it holds. */
async function hub(thread: Thread): Promise<string> {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  await mirror.savePrs(REPO, [redPr], [40], [])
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
  await threadStore.replace('beta', { bootId: 'b1', lastSeq: 1, stale: false, threads: [thread] })
  const link = createAgentLink({ store: threadStore, timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    github,
    link,
    allowCommands: true,
    rows: {
      now: () => NOW,
      ledger: () => ({ launches: [], snoozes: [], automation: [FIX], adopted: {} }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart: { max: 2, labels: ['approved'] } } } }) as never,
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

describe('a red PR whose last thread ended errored on a Claude authentication message', () => {
  it('reads a note naming the sign-in failure and the login step, and fix-clear counts the row as gated', async () => {
    const base = await hub(erroredFix(AUTH_ERROR))
    const row = await prRow(base)
    expect(row.state).toMatchObject({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'errored' } }, facts: { kind: 'red', why: ['checks'] } })
    expect(row.presentation).toMatchObject({ section: 'needs-you', need: 'fix' })
    expect(row.fixNote).toContain('Claude could not sign in')
    expect(row.fixNote).toContain('claude auth login')
    expect(classifyFixNote(row.fixNote).kind).toBe('auth')
    const cleared = await fixClear(base)
    expect(cleared.out).toContain('Fix rows a Fix thread can clear: 0\n')
    expect(cleared.out).toContain('Fix rows gated on a person or the launch cap, not counted: 1\n')
    expect(cleared.code).toBe(0)
  })

  it('starts no Fix on it', async () => {
    const calls: Array<{ key: string; op: string }> = []
    let ids = 0
    const runner = createLaunchRunner({
      sources: withRowFeed({
        github: () => ({ issues: [], prs: [prSnapshot(REPO, 40, { checks: 'failure', headSha: SHA, closes: [] })], envs: [], problem: null }),
        threads: () => [threadFacts(threadIdFor(PR_40, UUID(1)), { createdAt: at('11:00:30'), updatedAt: at('11:05:00'), branch: 'story/red-40', runs: [{ status: 'failed', ordinal: 1, requestedAt: at('11:00:30'), runId: 'run-1', error: AUTH_ERROR }], messages: [] })],
        ledger: () => ({ launches: [], snoozes: [], automation: [FIX], adopted: {} }),
        policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart: { max: 2, labels: ['approved'] } } } }) as never,
        startQueue: () => [],
        autostartRepos: () => null,
        disabledRepos: () => [],
        threadLimitPrefs: () => ({}),
        autostartLaunches: () => [],
        settle: async () => undefined,
      }, () => NOW),
      holds: async () => true,
      launch: async (key, op) => {
        calls.push({ key, op })
        return { queued: false }
      },
      admits: async () => undefined,
      startNow: async () => undefined,
      effects: createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW }),
      machine: 'beta',
      maxThreads: 4,
      now: () => NOW,
      automation: { record: async () => undefined, mark: async () => undefined },
      newId: () => `id-${(ids += 1)}`,
      warn: () => undefined,
    })
    await runner.pass()
    await runner.pass()
    expect(calls).toEqual([])
  })
})

describe('a red PR whose last thread ended errored on a message that is neither authentication nor quota', () => {
  it('reads no auth note, and fix-clear keeps counting the row', async () => {
    const base = await hub(erroredFix('Provider returned 500: internal error'))
    const row = await prRow(base)
    expect(classifyFixNote(row.fixNote).kind).not.toBe('auth')
    expect(row.fixNote ?? '').not.toMatch(/auth|sign in/i)
    const cleared = await fixClear(base)
    expect(cleared.out).toContain('Fix rows a Fix thread can clear: 1\n')
    expect(cleared.code).toBe(1)
  })
})
