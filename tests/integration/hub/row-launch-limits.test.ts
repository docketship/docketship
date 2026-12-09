// docketship#2273: the stored thread limits on a Start pressed at `POST /api/rows/{id}:start`, ported from the route-driven tests of thread-limits-api.test.ts
// ('a pressed Start under live thread limits' and the first of 'PUT /api/limits/autostart'). The limits are the shared prefs `settings:thread-limits` (total) and `settings:thread-limits:<machine>`,
// seeded in the store before the hub starts. The peer tests of that file have no hub counterpart (the hub reads no peer) and stay bridge-only. No test spawns `gh` or reaches T3.
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { ThreadSchema } from '@docketship/contracts'
import type { z } from 'zod'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import { START_QUEUE_SET, queueKeysOf } from '../../../src/launch/shared-start-queue.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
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

const issue = (number: number): MirrorIssue => ({
  number, title: `Story ${number}`, state: 'open', stateReason: null, body: `## Done when\n- [ ] it works (${number})\n\n## Won't\n- Anything else.\n\n## Related\n- #2: both assume the hub is up. agrees\n`, url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z', createdAt: `2026-11-01T08:0${number % 10}:00Z`, labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }], comments: [],
  parent: { number: 1, state: 'open', labels: ['epic'] },
})
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }

type AgentThread = z.infer<typeof ThreadSchema>
const SONNET = { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', options: [{ id: 'effort', value: 'high' }] }
const runningThread = (story: number): AgentThread => ({
  threadId: `dk.${b64(keyOf(story))}.0001`, title: `Work story ${story}`, projectId: 'p-beta',
  createdAt: iso('2026-11-06T11:58:00Z'), updatedAt: iso('2026-11-06T11:59:30Z'), settledAt: null, archivedAt: null, deletedAt: null,
  branch: `story/${story}-x`, worktreePath: `/tmp/wt-${story}`, parentThreadId: null,
  runs: [{ status: 'running', ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: `run-${story}` }],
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

async function connect(hub: RunningHub, threads: AgentThread[]): Promise<{ launches: Sent[] }> {
  const socket = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  const machine: { launches: Sent[] } = { launches: [] }
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as Sent
    if (message.requestId === undefined) return
    if (message.kind !== 'launch') return void socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: {} }))
    machine.launches.push(message)
    const record = { threadId: message.threadId, subjectKey: message.launch?.subjectKey ?? '', kind: message.launch?.kind ?? 'start', commandId: message.requestId, branch: message.worktree?.branch ?? null, createdAt: NOW, attemptedAt: NOW, sentAt: NOW, attempts: 1, step: 'thread', errorCode: null, errorText: null }
    socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: { threadId: message.threadId, ...(message.launch === undefined ? {} : { launch: record }) } }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: 'env-beta', bootId: 'boot-beta', lastSeq: 0 }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads }))
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const page = (await (await fetch(`${hub.url}/api/threads?$limit=100`, { headers: auth })).json()) as { data?: Array<{ machineId: string }> }
    if ((page.data ?? []).some((t) => t.machineId === 'beta')) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return machine
}

interface Rig { raw: StateStore; hub: RunningHub; beta: { launches: Sent[] }; pass(): Promise<{ launched: string[]; drained: string[] }>; press(story: number): Promise<Response> }

/** A hub holding the launch lease, with the config's cap at `maxThreads`, the stored limits `prefs` seeded, autostart on when `autostart`, and a beta agent that runs `running` stories. */
async function rig(options: { running: number[]; maxThreads?: number; prefs?: Record<string, unknown>; autostart?: boolean }): Promise<Rig> {
  const raw = createMemoryStateStore()
  const hubStore = openHubStore({ path: ':memory:' })
  const mirror = createHubMirrorStore(hubStore, () => undefined)
  const issues = [7, 8, 9, 10].map(issue)
  await mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, META)
  await raw.putRecords('prefs', Object.fromEntries(Object.entries(options.prefs ?? {}).map(([key, value]) => [key, { value: JSON.stringify(value) }])))
  const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart: options.autostart === true ? { max: 3, labels: ['approved'] } : null } } }
  const hub = await startHubServer({
    // docketship#2703: the launch runner takes its rows from the hub store's row feed.
    hubStore,
    port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, allowCommands: true, now: () => Date.parse(NOW),
    rows: { now: () => new Date(NOW), policy: () => policy },
    automationOwner: { holds: async () => true },
    automationTickMs: 3_600_000,
    launch: {
      defaultMachine: 'beta',
      config: {
        default: { modelSelection: SONNET, runtimeMode: 'full-access', interactionMode: 'default', baseBranch: 'develop' },
        projects: {},
        providers: [{ instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }] }],
        maxThreads: options.maxThreads ?? 4,
      },
    },
  } as unknown as Parameters<typeof startHubServer>[0]) as RunningHub & { launchRunner?: { pass(): Promise<{ launched: string[]; drained: string[] }> } }
  hubs.push(hub)
  const beta = await connect(hub, options.running.map(runningThread))
  // The hub reads the prefs off its ledger poll; the pass settles its sources first, a verb press does not.
  await new Promise((resolve) => setTimeout(resolve, 100))
  return {
    raw, hub, beta,
    pass: () => hub.launchRunner!.pass(),
    press: (story) => fetch(`${hub.url}/api/rows/${encodeURIComponent(keyOf(story))}:start`, { method: 'POST', headers: auth, body: '{}' }),
  }
}

const queueOf = async (r: Rig): Promise<string[]> => queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))

describe('a pressed Start under the stored thread limits (#840)', () => {
  // docketship#2273: replaces thread-limits-api.test.ts 'queues when the store lowers the machine cap below the running threads, with no restart'.
  it('queues when the stored machine cap is below the running threads, though the config allows more', async () => {
    const r = await rig({ running: [8, 9], maxThreads: 8, prefs: { 'settings:thread-limits:beta': { maxThreads: 2 } } })
    expect((await r.press(7)).status).toBe(200)
    expect(await queueOf(r)).toEqual([keyOf(7)])
    expect(r.beta.launches).toEqual([])
  })

  // docketship#2273: replaces the own-total half of thread-limits-api.test.ts 'queues when own plus peer running reaches the total, and launches while it is below'.
  it('queues when the running threads reach the stored total.maxThreads', async () => {
    const r = await rig({ running: [8, 9], prefs: { 'settings:thread-limits': { total: { maxThreads: 2 } } } })
    expect((await r.press(7)).status).toBe(200)
    expect(await queueOf(r)).toEqual([keyOf(7)])
    expect(r.beta.launches).toEqual([])
  })

  it('launches when the running threads are below the stored total.maxThreads', async () => {
    const r = await rig({ running: [8, 9], prefs: { 'settings:thread-limits': { total: { maxThreads: 3 } } } })
    expect((await r.press(7)).status).toBe(200)
    expect(r.beta.launches.map((l) => l.launch?.subjectKey)).toEqual([keyOf(7)])
    expect(await queueOf(r)).toEqual([])
  })

  // docketship#2273: replaces thread-limits-api.test.ts 'is not held back by autostartsPerHour 0'.
  it('is not held back by a stored autostartsPerHour of 0', async () => {
    const r = await rig({ running: [], prefs: { 'settings:thread-limits:beta': { autostartsPerHour: 0 } } })
    expect((await r.press(7)).status).toBe(200)
    expect(r.beta.launches.map((l) => l.launch?.subjectKey)).toEqual([keyOf(7)])
  })
})

describe('the machine autostart pause (FRAME-12, #1726)', () => {
  const PAUSED = { 'settings:thread-limits:beta': { autostartPausedAt: NOW } }

  // docketship#2273: replaces the manual-Start half of thread-limits-api.test.ts 'a machine pause stops the tick and a manual Start still launches'.
  it('stops the hub runner pass from launching, while a Start press still launches', async () => {
    const open = await rig({ running: [8], autostart: true })
    expect((await open.pass()).launched).not.toEqual([])
    const r = await rig({ running: [8], autostart: true, prefs: PAUSED })
    expect(await r.pass()).toEqual({ launched: [], drained: [] })
    expect(r.beta.launches).toEqual([])
    expect((await r.press(7)).status).toBe(200)
    expect(r.beta.launches.map((l) => l.launch?.subjectKey)).toEqual([keyOf(7)])
  })
})
