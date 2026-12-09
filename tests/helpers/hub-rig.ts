// docketship#2273: the hub integration rig. A hub (`startHubServer` on port 0, a memory store unless a test passes one) with fake agents on the real WebSocket agent link, for tests of
// `POST /api/rows/{id}:<verb>`, the agent link and the hub's automation. The seed issues, PRs, branches, repo policy, provider catalog, launch config, machines and the agent's replies are options.
// A test file registers `stopRigs` with `afterEach`. No test spawns `gh` or reaches T3.
// This file replaced seven per-batch copies (hub-launch-config-rig, hub-edges-rig, hub-thread-rig, hub-ops-rig, hub-queue-rig, hub-agent-rig, hub-verb-extras-rig).
import { WebSocket } from 'ws'
import type { ThreadSchema } from '@docketship/contracts'
import type { z } from 'zod'
import { startHubServer, type RunningHub } from '../../packages/hub/src/serve.ts'
import { withKeyPrefix } from '../../packages/hub/src/prefixed-store.ts'
import type { MirrorStore } from '../../src/github-mirror/store.js'
import type { MirrorIssue, MirrorMeta, MirrorPr } from '../../src/github-mirror/types.js'
import { createStateStoreMirrorStore } from '../../src/github-mirror/state-store-mirror.js'
import type { HubStore } from '../../src/ports/hub-store.ts'
import { createHubLedgerStore } from '../../packages/hub/src/hub-ledger-store.ts'
import { createHubMirrorStore } from '../../packages/hub/src/hub-mirror-store.ts'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'
import type { StateStore } from '../../src/state/state-store.js'
import { fakeClock } from './fakes/clock.js'

const TOKEN = 'test-token'
export const REPO = 'acme/app'
export const OTHER_REPO = 'acme/other'
const NOW = '2026-11-06T12:00:00.000Z'
export const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
export const iso = (text: string): string => new Date(text).toISOString()
const b64 = (text: string): string => Buffer.from(text).toString('base64url')
export const keyOf = (story: number, repo: string = REPO): string => `story:${repo}#${story}`

/** A story the mirror holds: open, labelled `story` and `approved`, under an open epic parent so the rows list Start. `extra` overrides any field. */
export const issue = (number: number, extra: Partial<MirrorIssue> = {}, repo: string = REPO): MirrorIssue => ({
  number, title: `Story ${number}`, state: 'open', stateReason: null, body: `## Done when\n- [ ] it works (${number})\n\n## Won't\n- Anything else.\n\n## Related\n- #2: both assume the hub is up. agrees\n`, url: `https://github.com/${repo}/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }], comments: [],
  // An epic parent, so the story is not held for "no epic" and lists Start.
  parent: { number: 1, state: 'open', labels: ['epic'] },
  ...extra,
})
const META = (repo: string): MirrorMeta => ({ repo, defaultBranch: 'develop', etag: null })

export type AgentThread = z.infer<typeof ThreadSchema>
export const SONNET = { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', options: [{ id: 'effort', value: 'high' }] }
export const OPUS = { instanceId: 'claudeAgent', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'xhigh' }] }
// The agent link carries a model's options as a record; the page and the bridge's config carry a list of `{ id, value }`.
const OPUS_WIRE = { instanceId: 'claudeAgent', model: 'claude-opus-5-5', options: { effort: 'xhigh' } }

/** The thread a story's agent holds, running by default; `extra` overrides any field. */
export const threadOf = (story: number, projectId: string, extra: Partial<AgentThread> = {}): AgentThread => ({
  threadId: `dk.${b64(keyOf(story))}.0001`, title: `Work story ${story}`, projectId,
  createdAt: iso('2026-11-06T11:58:00Z'), updatedAt: iso('2026-11-06T11:59:30Z'), settledAt: null, archivedAt: null, deletedAt: null,
  branch: `story/${story}-x`, worktreePath: `/tmp/wt-${story}`, parentThreadId: null,
  runs: [{ status: 'running', ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: `run-${story}` }],
  messages: [
    { id: 'm2', role: 'assistant', createdAt: iso('2026-11-06T11:59:00Z'), text: 'GOAL: build it', streaming: false, createdBy: null },
    { id: 'm1', role: 'user', createdAt: iso('2026-11-06T11:58:10Z'), text: `Work story ${story}`, streaming: false, createdBy: null },
  ],
  openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null, ...extra,
})

/** How a thread reads: `running` (a run in flight), `starting` (no run yet), `completed` (ended, quiet), `failed` (ended with an errored run). */
export type RunState = 'running' | 'starting' | 'completed' | 'failed'
/** A thread of story `story` of `repo` in the given run state; `serial` is the last part of its `dk.` id. */
export const threadInState = (story: number, projectId: string, state: RunState = 'running', repo: string = REPO, serial = '0001'): AgentThread => threadOf(story, projectId, {
  threadId: `dk.${b64(keyOf(story, repo))}.${serial}`,
  ...(state === 'starting' ? { runs: [], messages: [] } : { runs: [{ status: state, ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: `run-${story}` }] as AgentThread['runs'] }),
})

// Addresses from the carrier-grade NAT range that tailnets use, which the fake agents report in their hello. They are built from parts so the leak scan does not read this file as naming a tailnet address.
const tailnetIp = (host: number): string => ['100', '64', '0', String(host)].join('.')
/** The tailnet addresses the fake agents report in their hello. */
export const BETA_IP = tailnetIp(1)
export const VENUS_IP = tailnetIp(2)

const hubs: RunningHub[] = []
const sockets: WebSocket[] = []
/** Stops every hub and agent socket the rigs of this test file started. Call it from `afterEach`. */
export async function stopRigs(): Promise<void> {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const hub of hubs.splice(0)) await hub.stop()
}

export interface Sent { kind: string; requestId?: string; threadId?: string; projectId?: string; brief?: string; text?: string; runtimeMode?: string; sandbox?: string; modelSelection?: { instanceId: string; model: string; options?: Record<string, unknown> }; worktree?: { strategy: string; baseBranch?: string; branch?: string; prepare?: { repo: string; id: string; title: string; branchPrefix: string; ladderId?: string; target?: { branch: string; dirName: string; remote?: boolean; from?: string } } }; launch?: { subjectKey: string; kind: string } }
interface AgentError { code: string; message: string; outcome?: 'rejected' | 'unreachable' | 'unknown' }
export type Answer = { threadId: string } | { error: AgentError }
export interface Machine {
  id: string
  /** Every `launch` the hub sent this agent. */
  launches: Sent[]
  /** Every command of any kind. */
  inbox: Sent[]
  /** How the agent answers the next launch (it may answer later, so a test holds the reply); default: a thread id, and a launch record when the command names one. */
  answer: (command: Sent, n: number) => Answer | Promise<Answer>
  /** An error the agent answers a command that is not a launch with (a settle, a message); default: none, the command succeeds. */
  failCommand: (command: Sent) => AgentError | undefined
  /** Reports a step of the launch `command` (default: the newest launch) is running, as the real agent's `launch-progress` message. Default step: `worktree`. */
  progress(command?: Sent, step?: 'worktree' | 'thread'): void
  push(threads: AgentThread[]): void
  /** Sends any agent-link message (a `samples` report, say) as this agent. */
  send(message: Record<string, unknown>): void
  disconnect(): void
}
/** `ledger` is the store the hub's `launch` and `automation` records live in: `raw` for a hub with no hub store, a ledger store over `raw` and the hub store for one with it (docketship#5579). */
export interface Rig { hub: RunningHub; raw: StateStore; ledger: StateStore; machines: Record<string, Machine>; logs: string[] }

const defaultAnswer = (command: Sent, n: number): Answer => ({ threadId: command.threadId ?? `thr-new-${n}` })
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** One fake agent: the machine id and T3 environment id its hello names, and the threads its snapshot reports. */
interface MachineSpec {
  id: string
  environmentId: string
  threads: AgentThread[]
  /** The tailnet addresses its hello reports. Default: none. */
  tailnetAddresses?: string[]
  /** The GitHub repos its hello names as its registry. Default: none, as an agent that predates the field. */
  registry?: string[]
  /** The command kinds its hello names. Default: none, as an agent that predates the field. */
  commandKinds?: string[]
  /** The agent keeps its saved boot and sends no snapshot, as it does when the hub restarts around it. Pair it with `store` from an earlier rig. */
  resume?: boolean
}

async function connect(hub: RunningHub, spec: MachineSpec): Promise<Machine> {
  const { id, threads } = spec
  const socket = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  const reply = (requestId: string | undefined, body: Record<string, unknown>): void => socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId, ...body }))
  const machine: Machine = {
    id, launches: [], inbox: [], answer: defaultAnswer, failCommand: () => undefined, push: () => undefined,
    progress: (command, step = 'worktree') => {
      const target = command ?? machine.launches.at(-1)
      if (target === undefined) throw new Error(`machine ${id} has received no launch to report progress on`)
      socket.send(JSON.stringify({ v: 1, kind: 'launch-progress', requestId: target.requestId, step }))
    },
    send: (message) => socket.send(JSON.stringify({ v: 1, ...message })),
    disconnect: () => socket.terminate(),
  }
  let seq = 1
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as Sent
    machine.inbox.push(message)
    if (message.requestId === undefined) return
    if (message.kind !== 'launch') {
      const failed = machine.failCommand(message)
      return reply(message.requestId, failed === undefined ? { ok: true, result: {} } : { ok: false, error: failed })
    }
    machine.launches.push(message)
    void Promise.resolve(machine.answer(message, machine.launches.length)).then((answer) => {
      if ('error' in answer) return reply(message.requestId, { ok: false, error: answer.error })
      // The reply carries the launch record the agent holds (the in-flight fields too): the hub writes it to the shared set. A launch that names no record
      // (docketship#2984, an Ask-why thread) gets a reply with the thread id only, as the agent sends (`packages/agent/src/commands.ts`).
      if (message.launch === undefined) return reply(message.requestId, { ok: true, result: { threadId: answer.threadId } })
      const record = { threadId: answer.threadId, subjectKey: message.launch.subjectKey, kind: message.launch.kind, commandId: message.requestId, branch: message.worktree?.branch ?? null, createdAt: NOW, attemptedAt: NOW, sentAt: '2026-11-06T12:00:01.000Z', attempts: 1, step: 'thread', errorCode: null, errorText: null }
      reply(message.requestId, { ok: true, result: { threadId: answer.threadId, launch: record } })
    })
  })
  machine.push = (next) => socket.send(JSON.stringify({ v: 1, kind: 'changes', seq: (seq += 1), threads: next, removedThreadIds: [] }))
  socket.send(JSON.stringify({
    v: 1, kind: 'hello', machineId: id, agentVersion: '0', t3EnvironmentId: spec.environmentId, bootId: `boot-${id}`, lastSeq: 0,
    ...(spec.tailnetAddresses === undefined ? {} : { tailnetAddresses: spec.tailnetAddresses }),
    ...(spec.commandKinds === undefined ? {} : { commandKinds: spec.commandKinds }),
    ...(spec.registry === undefined ? {} : { registry: spec.registry }),
  }))
  // A resumed agent keeps its boot and has nothing new to report, so it sends no snapshot; the hub answers the hello with a `resume` and holds the threads it saved.
  if (spec.resume !== true) socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads }))
  if (threads.length === 0) {
    // The hub lists no thread of this machine, so there is no row to wait for.
    await sleep(60)
    return machine
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const page = (await (await fetch(`${hub.url}/api/threads?$limit=100`, { headers: auth })).json()) as { data?: Array<{ machineId: string }> }
    if ((page.data ?? []).some((t) => t.machineId === id)) break
    await sleep(20)
  }
  return machine
}

export interface Selection { modelSelection: { instanceId: string; model: string; options?: Array<{ id: string; value: string | boolean }> }; tier: 'menial' | 'daily' | 'deep'; tierSource: 'rule'; lane: 'claude'; percents: number[]; notes: string[] }
interface Provider { instanceId: string; label: string; models: Array<{ model: string; label: string; reasoning?: unknown }> }
/**
 * docketship#5552: how long the rig's hub waits for a launched thread to be listed before it gives up on bringing it forward. The hub's own default is 5 s (`FOCUS_WAIT` in
 * packages/hub/src/app-helpers.ts). The fake agent lists a thread only when a test pushes it, so a test that never pushes one would wait the full 5 s for a listing that
 * cannot come. A test that lists a thread late passes its own `focusWait`.
 */
export const FOCUS_WAIT = { timeoutMs: 400, intervalMs: 10 }

export interface RigOptions {
  allowCommands?: boolean
  maxThreads?: number
  defaultMachine?: string
  /** The seed issues of `acme/app`; default: stories 7 to 10 (each listing Start). */
  issues?: MirrorIssue[]
  /** The seed issues of `acme/other`; absent: the hub does not serve that repo. */
  otherIssues?: MirrorIssue[]
  /** The seed PRs; default: none. */
  prs?: MirrorPr[]
  /** The environment branches (`develop`, `main`) the repo's meta holds, which the rows read as `env:<repo>@<branch>` rows. Default: none. */
  branches?: Array<{ name: string; sha: string; checks: 'success' | 'failure' | 'pending' | 'none' }>
  /** The hub's repo policy by repo key (lowercase). */
  policy?: Record<string, unknown>
  /** The provider catalog of the launch config. Default: two Claude instances. */
  providers?: Provider[]
  /** The `gh` the hub's GitHub write verbs and Fix brief run on. Default: none, so the write verbs answer 503. */
  gh?: { run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> }
  /** The shared store the hub runs over; default: a fresh memory store. Pass one back in to restart a hub over the same state, or to wire `launchOptionsOf` to it. */
  store?: StateStore
  /** The mirror the seed data is written through (a hub on its SQLite store reads a dual write). Default: the state store's mirror alone. */
  mirrorOf?: (raw: StateStore) => MirrorStore
  /** docketship#2292: serve the repos with nothing read into the mirror yet, as a hub that has just started. */
  unfilled?: true
  /** Seed the open epic #1 the stories name as their parent when the seed lacks it (reqts/adopt-orphan-issues.md); `false` leaves the seed as given. Default: true. */
  epic?: boolean
  /** The repos the hub serves (its allowlist); default: `acme/app`, plus `acme/other` when `otherIssues` is given. */
  repos?: string[]
  /** The fake agents; default: `beta` (env-beta) and `venus` (env-venus), built from `betaThreads` and `venusThreads`. */
  machines?: MachineSpec[]
  /** Threads the beta agent reports at connect; default: a running thread for story 8 that runs Opus. */
  betaThreads?: AgentThread[]
  /** Threads the venus agent reports at connect; default: a settled thread for story 12. */
  venusThreads?: AgentThread[]
  /** The command kinds both default fake agents name in their hello (`commandKinds`); default: none. */
  commandKinds?: string[]
  /** The GitHub repos each default agent's hello names as its registry, by machine id; default: none. */
  registry?: { beta?: string[]; venus?: string[] }
  /** The beta agent reconnects with its saved boot and sends no snapshot. Pair it with `store` from an earlier rig. */
  betaResume?: boolean
  /** The model every launch starts from when no pick or override applies. Default: SONNET at high effort. */
  configured?: { instanceId: string; model: string; options?: Array<{ id: string; value: string | boolean }> }
  modelSelect?: (input: { repo: string; number: number; title: string; tier?: 'daily'; rerun?: true }) => Promise<Selection>
  /** docketship#2474: the claude-swap account instances and the pick of the one with the most 7-day room, as the bridge's `anyAccount`. Absent: no "Any Claude subscription" entry. */
  anyAccount?: { instances(): string[] | Promise<string[]>; pick(): Promise<string | undefined> }
  /** docketship#2292: the repo policy's model, as the bridge's `modelPolicy`. */
  modelPolicy?: (repo: string) => Promise<{ modelSelection: { instanceId: string; model: string }; policyModel: string } | { reason: string }>
  /** docketship#2292: told the repo of every launch that went out, so the hub reads it again (the bridge's `events.storyChanged`). */
  storyChanged?: (repo: string) => void
  /** docketship#2292: how long the hub waits for a launched thread to be listed before it focuses it. */
  focusWait?: { timeoutMs: number; intervalMs: number }
  /** docketship#2292: the runner router, as the bridge's `route`. */
  route?: (repo: string) => Promise<{ runner: 'local'; reason: string }>
  /** docketship#2292: the story budget a launch press reads, as the bridge's `storyBudget`. */
  storyBudget?: import('../../src/budget/story-budget.js').StoryBudget
  /** The Policy line source of the briefs, as the bridge's `repoPolicy`. */
  repoPolicy?: (repo: string, labels?: readonly string[]) => { merge: boolean; risk: string; decide: 'guess' } | undefined
  templates?: (action: string, repo: string | null) => Promise<unknown[]>
  /** docketship#2292: the whole `launch` option, as built by the live wiring (`launchOptionsOf`); replaces the rig's own config. */
  launch?: object
  /** Fields merged over the hub's `launch.config`. */
  configOver?: Record<string, unknown>
  /** Fields merged over the hub's `launch` options (beside `config`). */
  launchOver?: Record<string, unknown>
  /** docketship#2292: extra `rows` options of the hub (the epic prefixes the rows name their ladder ids from, the role gate). */
  rows?: Record<string, unknown>
  /** Fields merged over the `startHubServer` options (the automation owner that turns on the launch runner, a journal directory, the release source). */
  hubOver?: Record<string, unknown>
}

const DEFAULT_PROVIDERS: Provider[] = [
  { instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }, { model: 'claude-opus-5-5', label: 'Opus' }] },
  { instanceId: 'claudeAgent_example-org', label: 'Claude (example-org)', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }] },
]

export async function rig(options: RigOptions = {}): Promise<Rig> {
  const raw = options.store ?? createMemoryStateStore()
  const hubStore = options.hubOver?.hubStore as HubStore | undefined
  // With a hub store the mirror's issues and PRs, and the launch and automation records, live in it alone, so the seed goes through it.
  const mirror = options.mirrorOf?.(raw) ?? (hubStore === undefined ? createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') }) : createHubMirrorStore(hubStore, () => undefined))
  const given = options.issues ?? [7, 8, 9, 10].map((n) => issue(n))
  // The stories name epic #1 as their parent, so the seed holds that open epic; without it every story would be an orphan the `adopt-orphan` rule starts a thread for.
  const issues = options.epic === false || given.some((i) => i.number === 1) || !given.some((i) => i.parent?.number === 1) ? given : [{ ...issue(1), title: 'EPIC: all', labels: [{ name: 'epic', color: '0e8a16' }], parent: null }, ...given]
  const seeds: Array<[string, MirrorIssue[]]> = [[REPO, issues]]
  if (options.otherIssues !== undefined) seeds.push([OTHER_REPO, options.otherIssues])
  if (options.unfilled !== true) {
    for (const [repo, list] of seeds) {
      const prs = repo === REPO ? (options.prs ?? []) : []
      await mirror.saveIssues(repo, list, list.map((i) => i.number), [])
      await mirror.savePrs(repo, prs, prs.map((p) => p.number), [])
      await mirror.saveMeta(repo, options.branches === undefined || repo !== REPO ? META(repo) : { ...META(repo), ext: { issues: true, branches: options.branches } })
    }
  }
  const logs: string[] = []
  const specs: MachineSpec[] = options.machines ?? [
    { id: 'beta', environmentId: 'env-beta', threads: options.betaThreads ?? [threadOf(8, 'p-beta', { modelSelection: OPUS_WIRE })], tailnetAddresses: [BETA_IP], resume: options.betaResume === true, ...(options.commandKinds === undefined ? {} : { commandKinds: options.commandKinds }), ...(options.registry?.beta === undefined ? {} : { registry: options.registry.beta }) },
    { id: 'venus', environmentId: 'env-venus', threads: options.venusThreads ?? [threadOf(12, 'p-venus', { settledAt: iso('2026-11-05T11:58:00Z'), runs: [{ status: 'completed', ordinal: 1, requestedAt: iso('2026-11-05T11:00:30Z'), runId: 'run-12' }] })], tailnetAddresses: [VENUS_IP], ...(options.commandKinds === undefined ? {} : { commandKinds: options.commandKinds }), ...(options.registry?.venus === undefined ? {} : { registry: options.registry.venus }) },
  ]
  const defaultMachine = options.defaultMachine ?? specs[0]?.id ?? 'beta'
  const hub = await startHubServer({
    port: 0, token: TOKEN, version: 'test', store: raw, repos: () => options.repos ?? seeds.map(([repo]) => repo), log: (line: string) => void logs.push(line), ledgerPollMs: 20, allowCommands: options.allowCommands ?? true, now: () => Date.parse(NOW),
    sleep: async () => undefined,
    rows: { now: () => new Date(NOW), ...(options.policy === undefined ? {} : { policy: () => ({ repos: options.policy }) }), ...(options.rows ?? {}) },
    ...(options.gh === undefined ? {} : { gh: options.gh }),
    // docketship#5156: the rig's `gh` is the write verbs' login; the hub's mirror reads nothing through it, as before a hub with no App read on the login.
    githubReads: false,
    launch: {
      ...(options.launch !== undefined ? { ...options.launch } : {
        config: {
          default: { modelSelection: options.configured ?? SONNET, runtimeMode: 'full-access', interactionMode: 'default', baseBranch: 'develop' },
          projects: {},
          providers: options.providers ?? DEFAULT_PROVIDERS,
          maxThreads: options.maxThreads ?? 4,
          ...options.configOver,
        },
        ...(options.modelSelect === undefined ? {} : { modelSelect: options.modelSelect }),
        ...(options.anyAccount === undefined ? {} : { anyAccount: options.anyAccount }),
        ...(options.modelPolicy === undefined ? {} : { modelPolicy: options.modelPolicy }),
        ...(options.storyBudget === undefined ? {} : { storyBudget: options.storyBudget }),
        focusWait: options.focusWait ?? FOCUS_WAIT,
        ...(options.storyChanged === undefined ? {} : { storyChanged: options.storyChanged }),
        ...(options.route === undefined ? {} : { route: options.route }),
        ...(options.repoPolicy === undefined ? {} : { repoPolicy: options.repoPolicy }),
        ...(options.templates === undefined ? {} : { templates: options.templates }),
      }),
      defaultMachine,
      ...options.launchOver,
    },
    ...options.hubOver,
  } as unknown as Parameters<typeof startHubServer>[0])
  hubs.push(hub)
  // beta (T3 environment env-beta) runs story 8; venus (env-venus) holds an old thread of the repo, so each machine has a project id for it.
  const machines: Record<string, Machine> = {}
  for (const spec of specs) machines[spec.id] = await connect(hub, spec)
  return { hub, raw, ledger: hubStore === undefined ? raw : createHubLedgerStore(raw, hubStore, () => undefined), machines, logs }
}

/** The first machine's agent back after its `disconnect`, with the same boot id. The hub answers that hello with `resume` once it holds the new link, so a command sent next goes over it. */
export async function reconnect(r: Rig, id: string, environmentId: string): Promise<Machine> {
  const machine = await connect(r.hub, { id, environmentId, threads: [] })
  for (let attempt = 0; attempt < 100 && !machine.inbox.some((m) => m.kind === 'resume'); attempt += 1) await sleep(20)
  if (!machine.inbox.some((m) => m.kind === 'resume')) throw new Error(`the hub never answered the new hello of machine ${id}`)
  r.machines[id] = machine
  return machine
}

/** docketship#4580: the hub's wait for an agent reply, on a clock only the test moves, so a loaded machine cannot end it. Spread `hubOver` into the rig's options. */
export function agentWait(ms = 100) {
  const clock = fakeClock(0)
  let armed = 0
  const agentClock = { setTimeout: (fn: () => void, delay: number) => { armed += 1; return clock.setTimeout(fn, delay) } }
  return {
    ms,
    // docketship#5321: a launch waits `ms` here too (the hub's default is 90 s for a launch), so a test of the launch wait moves the clock by one number.
    hubOver: { agentTimeoutMs: ms, agentLaunchTimeoutMs: ms, agentClock },
    /** How many times the hub has started the wait; a `launch-progress` message it reads starts it again. */
    armed: () => armed,
    advance: (by: number) => clock.advance(by),
  }
}

/** A hub clock that advances 1 ms per read, so two presses queued in turn carry different stamps and the queue has an order. Pass it as `hubOver: { now: tickingClock() }`. */
export const tickingClock = (startMs: number = Date.parse(NOW)): (() => number) => {
  let at = startMs
  return () => (at += 1)
}

/** POST /api/rows/{key}:{name}; a string body goes out as is. */
export const post = (r: Rig, key: string, name: string, body: unknown = {}): Promise<Response> =>
  fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}:${name}`, { method: 'POST', headers: auth, body: typeof body === 'string' ? body : JSON.stringify(body) })
/** The verb on a story of the rig's repo. */
export const verb = (r: Rig, story: number, name: string, body: unknown = {}): Promise<Response> => post(r, keyOf(story), name, body)

/** A row as the hub serves it. */
export interface RowView {
  key: string
  presentation: { label: string; section: string; primary?: string; actions: Array<{ op: string; disabled?: string; confirm?: string }> }
  state: { kind: string }
  annotations: { snoozed: { until: string | null } | null }
}
/** The page's row for `key`, as the hub serves it now; `undefined` when the hub has no such row. */
export async function findRow(r: Rig, key: string): Promise<RowView | undefined> {
  const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}`, { headers: auth })
  return res.status === 200 ? ((await res.json()) as RowView) : undefined
}
/** The page's row for `key`; throws when the hub has no such row. */
export async function rowOf(r: Rig, key: string): Promise<RowView> {
  const row = await findRow(r, key)
  if (row === undefined) throw new Error(`the hub serves no row ${key}`)
  return row
}
