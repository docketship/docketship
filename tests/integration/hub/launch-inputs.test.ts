// docketship#2315 (reqts/hub-automation.md, story 7): the two inputs the hub's launch rules lacked, at the agent-link boundary.
// A real hub over a memory store; fake agents are raw WebSocket clients that record every command and answer as an agent does. The runner's pass is called directly and its timer is parked.
// No test starts T3, `gh` or a bridge.
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { ThreadSchema } from '@docketship/contracts'
import type { z } from 'zod'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import { createHubLedgerStore } from '../../../packages/hub/src/hub-ledger-store.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const NOW = '2026-11-06T12:00:00.000Z'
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
const threadOf = (story: number, run: { status: string; error?: string }): AgentThread => ({
  threadId: `dk.${b64(keyOf(story))}.0001`, title: `Work story ${story}`, projectId: 'p-beta',
  createdAt: iso('2026-11-06T11:58:00Z'), updatedAt: iso('2026-11-06T11:59:30Z'), settledAt: null, archivedAt: null, deletedAt: null,
  branch: `story/${story}-x`, worktreePath: `/tmp/wt-${story}`, parentThreadId: null,
  runs: [{ status: run.status, ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: run.status === 'running' ? `run-${story}` : null, error: run.error ?? null }],
  messages: [
    { id: 'm2', role: 'assistant', createdAt: iso('2026-11-06T11:59:00Z'), text: 'GOAL: build it', streaming: false, createdBy: null },
    { id: 'm1', role: 'user', createdAt: iso('2026-11-06T11:58:10Z'), text: `Work story ${story}`, streaming: false, createdBy: null },
  ],
  openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null,
} as AgentThread)

const hubs: RunningHub[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const hub of hubs.splice(0)) await hub.stop()
})

interface Sent { kind: string; requestId?: string; threadId?: string; repo?: string; id?: string; title?: string; ladderId?: string; launch?: { subjectKey: string; kind: string }; worktree?: { branch?: string; prepare?: { repo: string; id: string; title: string; ladderId?: string } } }
interface AgentOptions {
  threads: AgentThread[]
  /** The command kinds the agent names in its hello. */
  commandKinds?: string[]
  /** How the agent answers a launch. Default: success. */
  launchAnswer?: { code: 'invalid' | 'internal'; message: string }
  /** The answer to `worktree-clear`. */
  worktreeClear?: boolean
}
interface Machine { launches: Sent[]; clears: Sent[] }

async function connect(hub: RunningHub, id: string, environmentId: string, options: AgentOptions): Promise<Machine> {
  const socket = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  const machine: Machine = { launches: [], clears: [] }
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as Sent
    if (message.requestId === undefined) return
    const reply = (body: Record<string, unknown>): void => socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ...body }))
    if (message.kind === 'worktree-clear') {
      machine.clears.push(message)
      return reply({ ok: true, result: { worktreeClear: options.worktreeClear === true } })
    }
    if (message.kind !== 'launch') return reply({ ok: true, result: {} })
    machine.launches.push(message)
    if (options.launchAnswer !== undefined) return reply({ ok: false, error: options.launchAnswer })
    const record = { threadId: message.threadId, subjectKey: message.launch?.subjectKey ?? '', kind: message.launch?.kind ?? 'start', commandId: message.requestId, branch: message.worktree?.branch ?? null, createdAt: NOW, attemptedAt: NOW, sentAt: NOW, attempts: 1, step: 'thread', errorCode: null, errorText: null }
    reply({ ok: true, result: { threadId: message.threadId, launch: record } })
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: id, agentVersion: '0', t3EnvironmentId: environmentId, bootId: `boot-${id}`, lastSeq: 0, ...(options.commandKinds === undefined ? {} : { commandKinds: options.commandKinds }) }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: options.threads }))
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const page = (await (await fetch(`${hub.url}/api/threads?$limit=100`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as { data?: Array<{ machineId: string }> }
    if (options.threads.length === 0 || (page.data ?? []).some((t) => t.machineId === id)) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return machine
}

interface RigOptions {
  buildId?: string
  agent?: Partial<AgentOptions>
  /** Stories 7 to 10 start on their own while true. Default true. */
  autostart?: boolean
  /** Shared records the store holds before the hub reads it. */
  seed?: (raw: StateStore) => Promise<void>
}

async function rig(options: RigOptions = {}) {
  const raw = createMemoryStateStore()
  const hubStore = openHubStore({ path: ':memory:' })
  const mirror = createHubMirrorStore(hubStore, () => undefined)
  const issues = [7, 8, 9, 10].map(issue)
  await mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, META)
  await options.seed?.(createHubLedgerStore(raw, hubStore, () => undefined))
  const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart: options.autostart === false ? null : { max: 3, labels: ['approved'] } } } }
  const hub = await startHubServer({
    // docketship#2703: the launch runner takes its rows from the hub store's row feed.
    hubStore,
    port: 0, token: TOKEN, version: 'test', ...(options.buildId === undefined ? {} : { buildId: options.buildId }), store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, allowCommands: true, now: () => Date.parse(NOW),
    rows: { now: () => new Date(NOW), policy: () => policy },
    automationOwner: { holds: async () => true },
    automationTickMs: 3_600_000,
    launch: {
      defaultMachine: 'beta',
      config: {
        default: { modelSelection: SONNET, runtimeMode: 'full-access', interactionMode: 'default', baseBranch: 'develop' },
        projects: {},
        providers: [{ instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }] }],
        maxThreads: 4,
      },
    },
  } as unknown as Parameters<typeof startHubServer>[0]) as RunningHub & { launchRunner?: { pass(): Promise<{ launched: string[]; drained: string[] }> } }
  hubs.push(hub)
  const beta = await connect(hub, 'beta', 'env-beta', { threads: [threadOf(8, { status: 'running' })], ...options.agent })
  return { hub, raw, ledger: createHubLedgerStore(raw, hubStore, () => undefined), beta, pass: () => hub.launchRunner!.pass() }
}

const launchedStories = (m: Machine): string[] => m.launches.map((l) => l.launch?.subjectKey ?? '')
const retrySpent = (threadId: string, story: number) => ({ threadId, rule: 'retry', key: keyOf(story), value: null, at: iso('2026-11-06T08:00:00Z'), commandId: `cmd-${threadId}` })
const failedHubLaunch = (story: number, errorCode: string, over: Record<string, unknown> = {}) => ({
  threadId: `thr-failed-${story}`, subjectKey: keyOf(story), kind: 'start', createdAt: iso('2026-11-06T09:00:00Z'), attempts: 1, attemptedAt: iso('2026-11-06T09:00:00Z'), errorCode, errorText: 'it failed', dismissedAt: null, owner: 'hub:beta', ...over,
})
const seedFailure = (story: number, errorCode: string, over: Record<string, unknown> = {}) => async (raw: StateStore): Promise<void> => {
  await raw.putRecords('launch', { [keyOf(story)]: failedHubLaunch(story, errorCode, over) })
  await raw.putRecords('automation', { [`retry-${story}`]: retrySpent(`thr-failed-${story}`, story) })
}
const healRecords = async (raw: StateStore): Promise<Array<{ threadId: string; key: string | null }>> =>
  Object.values(await raw.getAllRecords('automation')).filter((r): r is { threadId: string; rule: string; key: string | null } => (r as { rule?: string }).rule === 'heal:cause-cleared')

describe('hub launch records carry the build id of an internal failure (docketship#2315)', () => {
  it('stamps the hub\'s build id on the shared launch record of a launch the agent failed', async () => {
    const r = await rig({ buildId: 'build-A', agent: { launchAnswer: { code: 'internal', message: 'boom' } } })
    await r.pass()
    const stories = launchedStories(r.beta)
    expect(stories.length).toBeGreaterThan(0)
    const stored = await r.ledger.getAllRecords('launch')
    for (const story of stories) expect(stored[story]).toMatchObject({ errorCode: 'internal', failedBuild: 'build-A' })
  })

  it('records the option a failed launch used, the same one the agent was sent, so a worktree probe can name its path', async () => {
    const r = await rig({ buildId: 'build-A', agent: { launchAnswer: { code: 'invalid', message: 'no worktree' } } })
    await r.pass()
    const first = r.beta.launches[0]
    const stored = await r.ledger.getAllRecords('launch')
    const prepare = first?.worktree?.prepare
    expect(prepare).toBeDefined()
    expect(stored[first?.launch?.subjectKey ?? '']).toMatchObject({ errorCode: 'worktree', args: { option: { id: prepare?.id, title: prepare?.title } } })
  })

  it('retries once an internal failure an older build recorded, once the hub runs another build', async () => {
    const r = await rig({ buildId: 'build-B', seed: seedFailure(7, 'internal', { failedBuild: 'build-A' }) })
    await r.pass()
    expect(launchedStories(r.beta)).toContain(keyOf(7))
    expect((await healRecords(r.ledger)).filter((h) => h.threadId === keyOf(7)).map((h) => h.key)).toEqual(['internal'])
    const before = r.beta.launches.length
    await r.pass()
    expect(r.beta.launches.filter((l) => l.launch?.subjectKey === keyOf(7)).length).toBe(r.beta.launches.slice(0, before).filter((l) => l.launch?.subjectKey === keyOf(7)).length)
  })

  it('leaves an internal failure with James while the hub still runs the build that recorded it', async () => {
    const r = await rig({ buildId: 'build-A', seed: seedFailure(7, 'internal', { failedBuild: 'build-A' }) })
    await r.pass()
    expect(launchedStories(r.beta)).not.toContain(keyOf(7))
  })
})

describe('hub cause-cleared probe asks the agent about a worktree path (docketship#2315)', () => {
  const seed = seedFailure(7, 'worktree', { args: { option: { id: '7', title: 'Story 7' } } })

  it('sends the agent a worktree-clear command naming the option, and retries once when the path is clear', async () => {
    const r = await rig({ buildId: 'build-A', seed, agent: { commandKinds: ['worktree-clear'], worktreeClear: true } })
    await r.pass()
    expect(r.beta.clears).toHaveLength(1)
    expect(r.beta.clears[0]).toMatchObject({ kind: 'worktree-clear', repo: REPO, id: '7', title: 'Story 7' })
    expect(launchedStories(r.beta)).toContain(keyOf(7))
    expect((await healRecords(r.ledger)).filter((h) => h.threadId === keyOf(7)).map((h) => h.key)).toEqual(['worktree'])
  })

  it('leaves the row with James while the agent reports the path is not clear', async () => {
    const r = await rig({ buildId: 'build-A', seed, agent: { commandKinds: ['worktree-clear'], worktreeClear: false } })
    await r.pass()
    expect(r.beta.clears).toHaveLength(1)
    expect(launchedStories(r.beta)).not.toContain(keyOf(7))
  })

  it('sends nothing to an agent that does not name worktree-clear in its hello', async () => {
    const r = await rig({ buildId: 'build-A', seed, agent: { worktreeClear: true } })
    await r.pass()
    expect(r.beta.clears).toEqual([])
    expect(launchedStories(r.beta)).not.toContain(keyOf(7))
  })
})

describe('hub quota relaunch reads modelSelect.overflow from the shared store (docketship#2315)', () => {
  const quotaThread = threadOf(9, { status: 'failed', error: 'Claude API rate limit reached. Try again later.' })
  const putModelSelect = (value: unknown) => async (raw: StateStore): Promise<void> => void (await raw.putRecords('prefs', { 'settings:model-select': { value: JSON.stringify(value) } }))
  const quota = (seed?: RigOptions['seed']) => rig({ buildId: 'build-A', autostart: false, ...(seed === undefined ? {} : { seed }), agent: { threads: [threadOf(8, { status: 'running' }), quotaThread] } })

  it('starts a story on the other lane when the store sets overflow', async () => {
    const r = await quota(putModelSelect({ overflow: true }))
    await r.pass()
    expect(launchedStories(r.beta)).toEqual([keyOf(9)])
  })

  it('waits for the claude lane when the store sets no overflow', async () => {
    const r = await quota()
    await r.pass()
    expect(launchedStories(r.beta)).toEqual([])
  })

  it('waits for the claude lane when the store sets overflow to false', async () => {
    const r = await quota(putModelSelect({ overflow: false }))
    await r.pass()
    expect(launchedStories(r.beta)).toEqual([])
  })
})
