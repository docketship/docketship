// docketship#2273: the hub's drain of the shared start queue, with the presses made on `POST /api/rows/{id}:<verb>`; ported from the bridge's start-max-threads.test.ts and launch-ops-max-threads.test.ts.
// A press at the thread cap goes to the shared queue; the launch runner's pass (`hub.launchRunner.pass()`, called directly, its timer parked) launches a queued press once a slot is free.
// The rig is the one of automation-launch.test.ts (a hub holding the launch lease, and fake agents on the real WebSocket agent link) with the presses made through the verbs. No test spawns `gh` or reaches T3.
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { ThreadSchema } from '@docketship/contracts'
import type { z } from 'zod'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import { START_QUEUE_SET, queueKeysOf, queuedBodyOf } from '../../../src/launch/shared-start-queue.js'
import type { MirrorIssue, MirrorMeta, MirrorPr } from '../../../src/github-mirror/types.js'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const NOW = '2026-11-06T12:00:00.000Z'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const iso = (text: string): string => new Date(text).toISOString()
const b64 = (text: string): string => Buffer.from(text).toString('base64url')
const keyOf = (story: number): string => `story:${REPO}#${story}`
const PR_KEY = `pr:${REPO}#91`

const issue = (number: number): MirrorIssue => ({
  number, title: `Story ${number}`, state: 'open', stateReason: null, body: `## Done when\n- [ ] it works (${number})\n\n## Won't\n- Anything else.\n\n## Related\n- #2: both assume the hub is up. agrees\n`, url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z', createdAt: `2026-11-01T08:0${number % 10}:00Z`, labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }], comments: [],
  parent: { number: 1, state: 'open', labels: ['epic'] },
})
const redPr: MirrorPr = { number: 91, title: 'feat: widgets', state: 'open', draft: false, headSha: 'a'.repeat(40), headRef: 'feature/widgets', baseRef: 'develop', updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'failure' }
/** docketship#4303: a PR red only on `moscow-review`, whose row waits on a reviewer and lists Review. */
const unreviewedPr: MirrorPr = {
  ...redPr,
  ext: { url: `https://github.com/${REPO}/pull/91`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: ['src/a.ts'], filesTruncated: false, author: 'example-owner', authorIsBot: false, failingCheckContexts: [{ name: 'moscow-review', conclusion: null, state: 'FAILURE' }] },
}
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
const ghFake = { run: async (args: readonly string[]): Promise<{ stdout: string; stderr: string }> => ({ stdout: args.join(' ').includes('/check-runs') ? JSON.stringify({ check_runs: [] }) : JSON.stringify({ head: { sha: 'prheadsha' } }), stderr: '' }) }

type AgentThread = z.infer<typeof ThreadSchema>
type RunState = 'running' | 'completed' | 'failed'
const SONNET = { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', options: [{ id: 'effort', value: 'high' }] }
const threadOf = (story: number, state: RunState = 'running'): AgentThread => ({
  threadId: `dk.${b64(keyOf(story))}.0001`, title: `Work story ${story}`, projectId: 'p-beta',
  createdAt: iso('2026-11-06T11:58:00Z'), updatedAt: iso('2026-11-06T11:59:30Z'), settledAt: null, archivedAt: null, deletedAt: null,
  branch: `story/${story}-x`, worktreePath: `/tmp/wt-${story}`, parentThreadId: null,
  runs: [{ status: state, ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: `run-${story}` }] as AgentThread['runs'],
  messages: [
    { id: 'm2', role: 'assistant', createdAt: iso('2026-11-06T11:59:00Z'), text: 'GOAL: build it', streaming: false, createdBy: null },
    { id: 'm1', role: 'user', createdAt: iso('2026-11-06T11:58:10Z'), text: `Work story ${story}`, streaming: false, createdBy: null },
  ],
  openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null,
})

const hubs: RunningHub[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const hub of hubs.splice(0)) await hub.stop()
})

interface Sent { kind: string; requestId?: string; threadId?: string; worktree?: { branch?: string }; launch?: { subjectKey: string; kind: string } }
interface Machine {
  launches: Sent[]
  /** How the agent answers the next launch; default: the thread id the hub named. */
  answer: (command: Sent, n: number) => { threadId: string } | { error: { code: string; message: string } }
  push(threads: AgentThread[]): void
}

async function connect(hub: RunningHub, threads: AgentThread[]): Promise<Machine> {
  const socket = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  const machine: Machine = { launches: [], answer: (command) => ({ threadId: command.threadId ?? 'thr-new' }), push: () => undefined }
  let seq = 1
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as Sent
    if (message.requestId === undefined) return
    if (message.kind !== 'launch') return void socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: {} }))
    machine.launches.push(message)
    const answer = machine.answer(message, machine.launches.length)
    if ('error' in answer) return void socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: false, error: answer.error }))
    const record = { threadId: answer.threadId, subjectKey: message.launch?.subjectKey ?? '', kind: message.launch?.kind ?? 'start', commandId: message.requestId, branch: message.worktree?.branch ?? null, createdAt: NOW, attemptedAt: NOW, sentAt: NOW, attempts: 1, step: 'thread', errorCode: null, errorText: null }
    socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: { threadId: answer.threadId, ...(message.launch === undefined ? {} : { launch: record }) } }))
  })
  machine.push = (next) => socket.send(JSON.stringify({ v: 1, kind: 'changes', seq: (seq += 1), threads: next, removedThreadIds: [] }))
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: 'env-beta', bootId: 'boot-beta', lastSeq: 0 }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads }))
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const page = (await (await fetch(`${hub.url}/api/threads?$limit=100`, { headers: auth })).json()) as { data?: Array<{ machineId: string }> }
    if ((page.data ?? []).some((t) => t.machineId === 'beta')) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return machine
}

interface Rig { hub: RunningHub; raw: StateStore; beta: Machine; pass(): Promise<{ launched: string[]; drained: string[] }> }

/** A hub that holds the launch lease with autostart off, and a beta agent that reports `threads`. */
async function rig(options: { maxThreads: number; threads: AgentThread[]; withPr?: boolean | MirrorPr; autostart?: { max: number }; rowsNow?: () => Date }): Promise<Rig> {
  const raw = createMemoryStateStore()
  const hubStore = openHubStore({ path: ':memory:' })
  const mirror = createHubMirrorStore(hubStore, () => undefined)
  const issues = [7, 8, 9, 10, 11].map(issue)
  const prs = options.withPr === undefined || options.withPr === false ? [] : [options.withPr === true ? redPr : options.withPr]
  await mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  await mirror.savePrs(REPO, prs, prs.map((p) => p.number), [])
  await mirror.saveMeta(REPO, META)
  // The hub clock advances 1 ms per read, so two presses queued in turn carry different stamps and the queue has an order.
  let hubClock = Date.parse(NOW)
  const hub = await startHubServer({
    // docketship#2703: the launch runner takes its rows from the hub store's row feed.
    hubStore,
    port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, allowCommands: true, now: () => (hubClock += 1),
    rows: { now: options.rowsNow ?? (() => new Date(NOW)), policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart: options.autostart ?? null } } }) },
    automationOwner: { holds: async () => true },
    automationTickMs: 3_600_000,
    gh: ghFake,
    launch: {
      defaultMachine: 'beta',
      config: {
        default: { modelSelection: SONNET, runtimeMode: 'full-access', interactionMode: 'default', baseBranch: 'develop' },
        projects: {},
        providers: [{ instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }] }],
        maxThreads: options.maxThreads,
      },
    },
  } as unknown as Parameters<typeof startHubServer>[0]) as RunningHub & { launchRunner?: { pass(): Promise<{ launched: string[]; drained: string[] }> } }
  hubs.push(hub)
  const beta = await connect(hub, options.threads)
  return { hub, raw, beta, pass: () => hub.launchRunner!.pass() }
}

const post = (r: Rig, key: string, name: string, body: unknown = {}): Promise<Response> => fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}:${name}`, { method: 'POST', headers: auth, body: JSON.stringify(body) })
const queueOf = async (r: Rig): Promise<string[]> => queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))
type RowView = { presentation: { label: string; actions: Array<{ op: string }> } }
const rowOf = async (r: Rig, key: string): Promise<RowView> => (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}`, { headers: auth })).json()) as RowView
/** Polls the hub's rows in 20 ms steps until `done` holds, as the hub derives rows off the ledger poll. */
async function until(r: Rig, key: string, done: (row: RowView) => boolean): Promise<RowView> {
  let row = await rowOf(r, key)
  for (let attempt = 0; attempt < 100 && !done(row); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    row = await rowOf(r, key)
  }
  return row
}
/** Story n's thread ends on the agent; resolves once the hub's row for it no longer reads Working. */
async function end(r: Rig, running: AgentThread[], ended: number): Promise<void> {
  r.beta.push(running)
  await until(r, keyOf(ended), (row) => row.presentation.label !== 'Working')
}

describe('the hub drains the shared start queue (docketship#537, docketship#2259)', () => {
  // docketship#2273: replaces start-max-threads.test.ts 'launches queued stories first come, first served, one per freed slot'.
  it('launches the older of two queued presses into the one free slot, and leaves the other queued', async () => {
    const r = await rig({ maxThreads: 2, threads: [threadOf(8), threadOf(9)] })
    expect((await post(r, keyOf(7), 'start')).status).toBe(200)
    expect((await post(r, keyOf(10), 'start')).status).toBe(200)
    expect(await queueOf(r)).toEqual([keyOf(7), keyOf(10)])
    await end(r, [threadOf(8), threadOf(9, 'completed')], 9)
    expect((await r.pass()).drained).toEqual([keyOf(7)])
    expect(r.beta.launches.map((l) => l.launch?.subjectKey)).toEqual([keyOf(7)])
    expect(await queueOf(r)).toEqual([keyOf(10)])
  })

  // docketship#2273: replaces start-max-threads.test.ts 'queues a second press on an already queued story once'. The queued row lists Cancel, Move to top and Start now but no Start, so the hub answers the repeat 409 (the bridge answered 202).
  it('keeps one queue entry and launches once when a Start press repeats on a queued row', async () => {
    const r = await rig({ maxThreads: 1, threads: [threadOf(8)] })
    expect((await post(r, keyOf(7), 'start')).status).toBe(200)
    expect((await post(r, keyOf(7), 'start')).status).toBe(409)
    expect(await queueOf(r)).toEqual([keyOf(7)])
    await end(r, [threadOf(8, 'completed')], 8)
    expect((await r.pass()).drained).toEqual([keyOf(7)])
    expect(r.beta.launches).toHaveLength(1)
  })

  // docketship#2273: replaces start-max-threads.test.ts 'answers a second press that names another environment with 409 naming the queued press, and keeps the first body' and 'answers a second press with the same environment 202 queued, and queues one entry'.
  // The hub answers both repeats 409 (the queued row lists no Start), where the bridge answered the same-environment repeat 202.
  it.each([{ environmentId: 'env-venus' }, { environmentId: 'env-beta' }])('answers a repeated Start press naming $environmentId with 409 and keeps the first queued body', async (second) => {
    const r = await rig({ maxThreads: 1, threads: [threadOf(8)] })
    expect((await post(r, keyOf(7), 'start')).status).toBe(200)
    const first = await queuedBodyOf(r.raw, keyOf(7))
    expect((await post(r, keyOf(7), 'start', second)).status).toBe(409)
    expect(await queuedBodyOf(r.raw, keyOf(7))).toEqual(first)
    expect(first).not.toHaveProperty('environmentId')
    expect(await queueOf(r)).toEqual([keyOf(7)])
  })

  // docketship#2273: replaces start-max-threads.test.ts 'makes the third queued press the next one admitted when a slot frees'.
  it('launches a press moved to the top ahead of the two queued before it', async () => {
    const r = await rig({ maxThreads: 2, threads: [threadOf(8), threadOf(9)] })
    for (const story of [7, 10, 11]) expect((await post(r, keyOf(story), 'start')).status).toBe(200)
    expect((await post(r, keyOf(11), 'move-to-top')).status).toBe(200)
    expect(await queueOf(r)).toEqual([keyOf(11), keyOf(7), keyOf(10)])
    await end(r, [threadOf(8), threadOf(9, 'completed')], 9)
    expect((await r.pass()).drained).toEqual([keyOf(11)])
    expect(await queueOf(r)).toEqual([keyOf(7), keyOf(10)])
  })

  // docketship#2273: replaces start-max-threads.test.ts 'queues Start new ...' and launch-ops-max-threads.test.ts 'queues Fix on a red PR ... and launches it once one ends'.
  it.each([
    { verb: 'start-new', key: keyOf(9), kind: 'start', threads: [threadOf(8), threadOf(9, 'failed')], withPr: false },
    { verb: 'fix', key: PR_KEY, kind: 'fix', threads: [threadOf(8)], withPr: true },
  ])('a queued $verb press drains as its own launch kind ($kind)', async ({ verb, key, kind, threads, withPr }) => {
    const r = await rig({ maxThreads: 1, threads, withPr })
    expect((await post(r, key, verb)).status).toBe(200)
    expect(await queueOf(r)).toEqual([key])
    expect(r.beta.launches).toEqual([])
    await end(r, threads.map((t) => (t.threadId === threadOf(8).threadId ? threadOf(8, 'completed') : t)), 8)
    expect((await r.pass()).drained).toEqual([key])
    expect(r.beta.launches.map((l) => l.launch)).toEqual([{ subjectKey: key, kind }])
    expect(await queueOf(r)).toEqual([])
  })

  // A launch T3 never lists reads `failed: not-listed` from the clock and records no error code (src/core/model.ts:276). The hub's Retry looked only at records with an error code, so it answered 409 "has no failed launch to retry" on every press.
  it('retries a Start that T3 never listed', async () => {
    let rowsNow = new Date(NOW)
    const r = await rig({ maxThreads: 2, threads: [threadOf(8)], rowsNow: () => rowsNow })
    r.beta.answer = () => ({ threadId: 'thr-never-listed' })
    expect((await post(r, keyOf(7), 'start')).status).toBe(200)
    rowsNow = new Date(Date.parse(NOW) + 3_600_000)
    await until(r, keyOf(7), (row) => row.presentation.actions.some((a) => a.op === 'retry'))
    expect((await rowOf(r, keyOf(7))).presentation.actions.map((a) => a.op)).toContain('retry')
    r.beta.answer = (command) => ({ threadId: command.threadId ?? 'thr-new' })
    r.beta.launches.length = 0
    expect((await post(r, keyOf(7), 'retry')).status).toBe(200)
    expect(r.beta.launches.map((l) => l.launch)).toEqual([{ subjectKey: keyOf(7), kind: 'start' }])
  })

  // docketship#2470: the drain runs the queued press under `start-now`, and a queued Retry named no failed launch to repeat, so `briefFor` threw and the press stayed queued with a logged error.
  it('a queued retry press of a failed Start launches once when a slot frees', async () => {
    const r = await rig({ maxThreads: 2, threads: [threadOf(8)] })
    r.beta.answer = () => ({ error: { code: 't3-unreachable', message: 'T3 is not answering' } })
    expect((await post(r, keyOf(7), 'start')).status).toBe(503)
    await until(r, keyOf(7), (row) => row.presentation.actions.some((a) => a.op === 'retry'))
    r.beta.answer = (command) => ({ threadId: command.threadId ?? 'thr-new' })
    r.beta.launches.length = 0
    // Story 9 takes the second slot, so the retry press meets the cap and queues.
    r.beta.push([threadOf(8), threadOf(9)])
    await until(r, keyOf(9), (row) => row.presentation.label === 'Working')
    expect((await post(r, keyOf(7), 'retry')).status).toBe(200)
    expect(await queueOf(r)).toEqual([keyOf(7)])
    expect(r.beta.launches).toEqual([])
    await end(r, [threadOf(8), threadOf(9, 'completed')], 9)
    expect((await r.pass()).drained).toEqual([keyOf(7)])
    expect(r.beta.launches.map((l) => l.launch)).toEqual([{ subjectKey: keyOf(7), kind: 'start' }])
    expect(await queueOf(r)).toEqual([])
  })

  // Live, 2026-12-22: four Start review presses queued at the cap, and the drain dropped each one with 409 "review is not available on this row". The page row lists Review; the core row the drain admits on does not.
  it('a queued Review press on a PR red only on moscow-review launches once when a slot frees', async () => {
    const r = await rig({ maxThreads: 1, threads: [threadOf(8)], withPr: unreviewedPr, autostart: { max: 1 } })
    const waiting = await until(r, PR_KEY, (row) => row.presentation.actions.some((a) => a.op === 'review'))
    expect(waiting.presentation.actions.map((a) => a.op)).toContain('review')
    expect((await post(r, PR_KEY, 'review')).status).toBe(200)
    expect(await queueOf(r)).toEqual([PR_KEY])
    await end(r, [threadOf(8, 'completed')], 8)
    expect((await r.pass()).drained).toEqual([PR_KEY])
    expect(r.beta.launches.map((l) => l.launch)).toEqual([{ subjectKey: PR_KEY, kind: 'review' }])
    expect(await queueOf(r)).toEqual([])
  })
})
