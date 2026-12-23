import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Server } from 'node:http'
import type { TokenBroker } from '../../../src/github-app/token-broker.ts'
import { createPickerMirrorSource } from '../../../src/github-mirror/adapters/picker-source.ts'
import type { Graph } from '../../../src/producer/issue-graph/schema.ts'
import type { ViewOps } from '../../../src/templates/view-ops.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.ts'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.ts'
import type { CheckRun } from './github-read/check-runs.ts'
import type { CommitStatus } from './github-read/commit-statuses.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import type { AgentLinkThread } from '@docketship/contracts'
import { nodeGitRunner } from '../../../src/launch/worktree.ts'
import { createAgent, createT3Commands, createT3ThreadReader, createWsSocketFactory, type Agent, type T3CommandClient } from '../../agent/src/index.js'
import { createAgentLink } from './agent-link.ts'
import { createAsks, type Asks } from './ask-service.ts'
import { createHubApp, type HubOptions } from './app.ts'
import { createHubGithub } from './github.ts'
import { createHubLedger, readOnlyView } from './ledger-sync.ts'
import { createWakeBus } from './live-events.ts'
import type { HubPage } from './page.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import { createRowWrites } from './row-writes.ts'
import { interceptPreview } from './sandbox-preview.ts'
import { readGithubSnapshot } from './mirror-snapshot.ts'
import { createMemoryThreadStore } from './thread-store.ts'
import { DEFAULT_RESERVE_SLOTS } from '../../../src/limits/effective.ts'

export interface HubSandboxOptions {
  /** Where the state directory is made. */
  tmpRoot: string
  /** The bearer token the hub requires. */
  token: string
  now: () => Date
  newId: () => string
  log: (message: string) => void
  /** Whether the sandbox hub holds a fake GitHub App broker. Default true; false makes `:token` answer 503. */
  appBroker?: boolean
  /** docketship#362: called for every HTTP request the hub's listener receives (not the in-process agents' websocket traffic), so a caller can tell an idle sandbox from a used one. */
  onRequest?: () => void
  /**
   * docketship#2801: the picker page the hub serves over a fixture issue graph, which `docketship sandbox up` reads with `drive` and `journey:` runs. Absent: the hub serves `/api` only.
   * The graph goes to the mirror the rows derive from, in place of the `sandbox/repo` issue; `startQueue` is the subject keys whose Start waits in the queue; `views` keeps the page's saved views.
   * The in-process agent reports the graph's repo as its registry, so the page reads one connected machine.
   */
  picker?: {
    page: HubPage
    graph: Graph
    startQueue?: readonly string[]
    projects?: ReadonlyArray<{ dir: string; repo: string }>
    views?: ViewOps
    /**
     * docketship#2829: the fake remote T3 ("Beta"). A second in-process agent reports its threads while `alive()` answers true and disconnects while it does not, so the hub's health names the machine
     * unreachable (`t3 stop`) and clears it when the remote answers again (`t3 start`).
     */
    remote?: SandboxRemote
  }
}

/** docketship#2829: the remote T3 a sandbox hub's second agent reads. */
interface SandboxRemote {
  /** The machine id its agent reports under. */
  machineId: string
  /** The name the page shows for the machine (`Beta`). */
  label: string
  /** T3's environment id for the remote. */
  environmentId: string
  /** True while the remote answers its `/health` probe. */
  alive(): Promise<boolean>
  /** The remote's threads, as the link carries them. */
  threads(): Promise<AgentLinkThread[]>
}

export interface HubSandbox {
  url: string
  token: string
  stateDir: string
  /** Stops the agent and the hub, then removes the state directory. */
  stop(): Promise<void>
}

/** docketship#2998: the fixture thread that asks James a typed question. Its pending request and its `docketship_ask` block are what the picker's ask card reads. */
const ASK_THREAD = { id: 'sandbox-thread-ask', title: 'Sandbox ask thread' } as const

/** The threads the fixture database holds; a sandbox is ready when the hub holds this many. */
const FIXTURE_THREADS = [
  { id: 'sandbox-thread-1', title: 'Sandbox thread one' },
  { id: 'sandbox-thread-2', title: 'Sandbox thread two' },
  ASK_THREAD,
] as const

/** docketship#2998: the typed ask of the fixture thread. `blocks` names the story it holds up; the class is on the default owner-only list, so the hub's check passes. */
const fixtureAsk = (blocks: string): Record<string, unknown> => ({
  class: 'architecture',
  question: 'Which queue should the sandbox sync use?',
  why: 'The sync job reads the queue on every tick, and the two options differ in cost and in how a failed job retries.',
  blocks: [blocks],
  options: [
    { label: 'SQLite queue table', pros: 'Already deployed; no new service.', cons: 'A crash loses the in-flight job.', evidence: [] },
    { label: 'Postgres table', pros: 'A failed job stays on disk and retries.', cons: 'Adds a polling query to every tick.', evidence: [] },
  ],
  pick: 'SQLite queue table',
})

/** The one repo a sandbox hub serves, the issue its mirror holds, and the token its fake App broker hands out. */
const SANDBOX_REPO = 'sandbox/repo'
const SANDBOX_TOKEN = 'ghs_sandbox_token'
const TOKEN_TTL_MS = 60 * 60_000

const sandboxIssue = (updatedAt: string): MirrorIssue => ({
  number: 1,
  title: 'Sandbox issue',
  state: 'open',
  stateReason: null,
  body: 'An issue the sandbox mirror holds.',
  url: `https://github.com/${SANDBOX_REPO}/issues/1`,
  updatedAt,
  labels: [],
  comments: [],
})

/** docketship#4014: the one PR the sandbox mirror holds, with a failing aggregate, and the check runs and commit statuses the sandbox answers for its head (no `gh` runs). */
const SANDBOX_PR_SHA = 'b'.repeat(40)
const sandboxPr = (updatedAt: string): MirrorPr => ({
  number: 2,
  title: 'Sandbox PR',
  state: 'open',
  draft: false,
  headSha: SANDBOX_PR_SHA,
  headRef: 'story/sandbox',
  baseRef: 'develop',
  updatedAt,
  labels: [],
  checks: 'failure',
})
const SANDBOX_CHECK_RUNS: readonly CheckRun[] = [
  { name: 'typecheck', status: 'completed', conclusion: 'success', startedAt: '2026-11-05T11:00:00.000Z', completedAt: '2026-11-05T11:02:00.000Z', detailsUrl: null },
  { name: 'test', status: 'completed', conclusion: 'failure', startedAt: '2026-11-05T11:00:00.000Z', completedAt: '2026-11-05T11:05:00.000Z', detailsUrl: null },
]
const SANDBOX_COMMIT_STATUSES: readonly CommitStatus[] = [
  { context: 'ci/legacy-lint', state: 'success', description: 'lint passed', targetUrl: null, createdAt: '2026-11-05T11:00:00.000Z', updatedAt: '2026-11-05T11:01:00.000Z' },
  { context: 'deploy/preview', state: 'pending', description: null, targetUrl: null, createdAt: '2026-11-05T11:00:00.000Z', updatedAt: '2026-11-05T11:00:00.000Z' },
]

/** An `app` broker with no network: it covers the sandbox repo only. */
const fakeBroker = (now: () => Date, covered: string): TokenBroker => ({
  kind: 'app',
  tokenFor: async (repo) => (repo.toLowerCase() === covered ? SANDBOX_TOKEN : null),
  cachedTokenFor: (repo) => (repo.toLowerCase() === covered ? SANDBOX_TOKEN : null),
  scopedTokenFor: async (repo) => (repo.toLowerCase() === covered ? { token: SANDBOX_TOKEN, expiresAt: now().getTime() + TOKEN_TTL_MS, cached: false } : null),
})

const READY_TIMEOUT_MS = 10_000
const POLL_MS = 1000

/** The tables the agent's reader selects from, in T3's column layout. */
function seedFixtureDb(dbPath: string, createdAt: string, blockedRef: string): void {
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode=WAL')
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      status TEXT NOT NULL, requested_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, node_id TEXT,
      ordinal INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_runtime_requests (runtime_request_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, node_id TEXT,
      kind TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL, child_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, streaming INTEGER, created_at TEXT, payload_json TEXT);
    CREATE TABLE scheduled_tasks (task_id TEXT PRIMARY KEY, title TEXT NOT NULL, thread_id TEXT, created_by TEXT, schedule_json TEXT);
  `)
  const insert = db.prepare('INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, created_at, updated_at, archived_at, deleted_at, payload_json) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)')
  for (const thread of FIXTURE_THREADS) insert.run(thread.id, 'sandbox-project', thread.title, createdAt, createdAt, JSON.stringify({ title: thread.title, worktreePath: null }))
  // docketship#2998: the ask thread's run is open, its newest assistant message holds the `docketship_ask` block, and its `user_input` request is pending, as T3 holds a thread that called AskUserQuestion.
  const ask = fixtureAsk(blockedRef)
  const node = `${ASK_THREAD.id}-node`
  db.prepare('INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, payload_json) VALUES (?, ?, 1, ?, ?, ?)').run(`run-${ASK_THREAD.id}`, ASK_THREAD.id, 'running', createdAt, '{}')
  db.prepare('INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, role, streaming, created_at, payload_json) VALUES (?, ?, ?, 0, ?, ?)').run(
    `${ASK_THREAD.id}-message`, ASK_THREAD.id, 'assistant', createdAt, JSON.stringify({ text: `Two queues fit. Claude recommends the SQLite queue table.\n\n\`\`\`docketship_ask\n${JSON.stringify(ask)}\n\`\`\`` }),
  )
  db.prepare('INSERT INTO orchestration_v2_projection_runtime_requests (runtime_request_id, thread_id, node_id, kind, status, created_at, resolved_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)').run(
    `${ASK_THREAD.id}-request`, ASK_THREAD.id, node, 'user_input', 'pending', createdAt, '{}',
  )
  db.prepare('INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, ordinal, type, status, updated_at, payload_json) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)').run(
    `${ASK_THREAD.id}-item`, ASK_THREAD.id, `run-${ASK_THREAD.id}`, node, 'user_input_request', 'pending', createdAt, JSON.stringify({ questions: [{ id: 'q1', question: String(ask.question) }] }),
  )
  db.close()
}

/** A T3 client that records nothing and succeeds, so a verb sent through the hub gets a reply without a real T3. */
const fakeT3Client: T3CommandClient = {
  launchThread: async () => ({ threadId: 'sandbox-launched' }),
  deleteThread: async () => ({ sequence: 1 }),
  settleThread: async () => ({ sequence: 1 }),
  dispatchMessage: async () => ({ sequence: 1 }),
  interruptRun: async () => ({ sequence: 1 }),
}

/** The machine a sandbox hub's own agent reports as, and the one a Start with no environment runs on. */
const LOCAL_MACHINE = 'alpha'
const GB = 1024 ** 3
/** How often the remote supervisor probes the fake remote T3; a `t3 stop` shows within about this long plus the probe's own timeout. */
const REMOTE_PROBE_MS = 400

/** What a sandbox launch config reads: the default model and mode a press without an override uses. No provider is listed, so nothing reaches a model. */
const SANDBOX_LAUNCH_CONFIG: NonNullable<HubOptions['launch']>['config'] = {
  default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
  projects: {},
  providers: [],
}

/**
 * docketship#2829: the T3 client of a sandbox hub that serves a picker page. It holds the fixture checkout as T3's one project and lists each thread a Start launches in the fixture database the agent
 * reads, as the real T3 lists it; no thread starts anywhere.
 */
function localT3Client(dbPath: string, checkouts: readonly string[], now: () => Date): T3CommandClient {
  const projects = checkouts.map((workspaceRoot, i) => ({ id: i === 0 ? 'sandbox-project' : `sandbox-project-${i}`, workspaceRoot }))
  return {
    ...fakeT3Client,
    shell: async () => ({ projects: projects.map((p) => ({ ...p })), threads: [] }),
    createProject: async (input) => {
      projects.push({ id: input.projectId, workspaceRoot: input.workspaceRoot })
      return { id: input.projectId, workspaceRoot: input.workspaceRoot }
    },
    launchThread: async (input) => {
      const at = now().toISOString()
      const db = new DatabaseSync(dbPath)
      try {
        db.prepare('INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, created_at, updated_at, archived_at, deleted_at, payload_json) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)').run(
          input.threadId, input.projectId, input.title, at, at, JSON.stringify({ title: input.title, worktreePath: input.worktreePath ?? null, branch: input.branch ?? null, modelSelection: input.modelSelection }),
        )
        db.prepare('INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, payload_json) VALUES (?, ?, 1, ?, ?, ?)').run(`run-${input.threadId}`, input.threadId, 'running', at, '{}')
      } finally {
        db.close()
      }
      return { threadId: input.threadId }
    },
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** A hub on a free port with an in-memory store, and an in-process agent that reports a fixture T3 database through a fake T3 client. */
export async function startHubSandbox(options: HubSandboxOptions): Promise<HubSandbox> {
  const stateDir = mkdtempSync(join(options.tmpRoot, 'docketship-hub-sandbox-'))
  const dbPath = join(stateDir, 'statev2.sqlite')
  const picker = options.picker
  seedFixtureDb(dbPath, options.now().toISOString(), picker === undefined ? `${SANDBOX_REPO}#1` : `${picker.graph.repo}#5`)

  const bus = createWakeBus()
  // docketship#2998: the typed asks read the link (to reply) and are checked on each thread report, so the link's hooks read this variable when they fire.
  let asks: Asks | undefined
  const link = createAgentLink({
    onChange: () => bus.wake(),
    store: createMemoryThreadStore(),
    timeoutMs: 10_000,
    log: options.log,
    newId: options.newId,
    onThreadChange: async (machineId, held, next) => {
      await asks?.onThreadChange(machineId, held, next)
    },
    onMachineThreads: async (machineId, threads) => {
      await asks?.scan(machineId, threads)
    },
  })
  asks = createAsks({
    threads: () => link.list(),
    held: (threadId) => link.get(threadId),
    ownerOnly: () => undefined,
    subjectOf: () => undefined,
    reply: (threadId, text) => link.command(threadId, 'answer', text),
    message: (threadId, text) => link.command(threadId, 'message', text),
    now: options.now,
    onChange: () => bus.wake(),
    log: options.log,
  })
  const githubStore = createMemoryStateStore()
  const createdAt = options.now().toISOString()
  if (picker === undefined) {
    const seed = createStateStoreMirrorStore({ store: githubStore })
    await seed.saveIssues(SANDBOX_REPO, [sandboxIssue(createdAt)], [1], [])
    await seed.savePrs(SANDBOX_REPO, [sandboxPr(createdAt)], [2], [])
  }
  // The repo the hub serves and the broker covers: the picker's fixture repo, else the one `sandbox/repo` issue.
  const repo = picker === undefined ? SANDBOX_REPO : picker.graph.repo.toLowerCase()
  if (picker !== undefined) await createPickerMirrorSource({ store: createStateStoreMirrorStore({ store: githubStore }) }).save(picker.graph.repo, { etag: null, graph: picker.graph })
  const github = createHubGithub({ store: githubStore, repos: [repo], ...(options.appBroker === false ? {} : { broker: fakeBroker(options.now, repo), readChecks: async (_repo, sha) => (sha === SANDBOX_PR_SHA ? { runs: [...SANDBOX_CHECK_RUNS], statuses: [...SANDBOX_COMMIT_STATUSES] } : { runs: [], statuses: [] }) }), now: () => options.now().getTime() })
  // docketship#2829: with a picker page the hub holds the launch ledger in memory: a Start press writes its launch record through `writes`, and the rows read it back through `ledger`.
  const ledgerStore = createMemoryStateStore()
  const writes = picker === undefined ? undefined : createRowWrites({ store: ledgerStore, now: options.now, warn: options.log, host: 'sandbox', onHeld: async () => false })
  const ledger = picker === undefined ? undefined : createHubLedger({ shared: readOnlyView(ledgerStore), reported: () => link.reported(), reportedVersion: () => link.reportedVersion(), warn: options.log })
  await writes?.start()
  await ledger?.refresh()
  const machineLabel = (machineId: string): string => (picker?.remote !== undefined && machineId === picker.remote.machineId ? picker.remote.label : 'This machine')
  const app = createHubApp({
    token: options.token,
    version: 'sandbox',
    link,
    github,
    asks,
    ...(picker === undefined
      ? {}
      : {
          page: picker.page,
          liveWake: bus.subscribe,
          ...(picker.views === undefined ? {} : { settings: { views: picker.views } }),
          launch: { defaultMachine: LOCAL_MACHINE, config: SANDBOX_LAUNCH_CONFIG, storyChanged: () => undefined },
          // docketship#2951: two fixture machines for the home's System health card: this one hot (load 19.4 over its limit of 16), the remote one calm.
          env: {
            now: options.now,
            reserveSlots: () => DEFAULT_RESERVE_SLOTS,
            machines: async () => [
              { machine: LOCAL_MACHINE, loadOne: 19.4, cores: 8, cpuBusy: null, maxLoad: 16, freeMemoryBytes: 8 * GB, totalMemoryBytes: 32 * GB, threads: 1, maxThreads: 4 },
              ...(picker.remote === undefined ? [] : [{ machine: picker.remote.machineId, loadOne: 3.2, cores: 8, cpuBusy: null, maxLoad: 16, freeMemoryBytes: 21 * GB, totalMemoryBytes: 32 * GB, threads: 0, maxThreads: 4 }]),
            ],
          },
          rows: {
            now: options.now,
            machineLabel,
            ...(picker.projects === undefined ? {} : { projects: () => picker.projects ?? [] }),
            ...(picker.startQueue === undefined ? {} : { startQueue: () => picker.startQueue ?? [] }),
            ...(writes === undefined || ledger === undefined
              ? {}
              : { writes, ledger: ledger.ledger, ledgerVersion: () => ledger.version(), settle: async () => { await ledger.settle(); bus.wake() } }),
          },
        }),
  })
  let server: Server | undefined
  let stopAgent: (() => void) | undefined
  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    stopAgent?.()
    link.close()
    const closing = server
    if (closing !== undefined) {
      await new Promise<void>((resolve) => {
        closing.close(() => resolve())
        closing.closeAllConnections()
      })
    }
    rmSync(stateDir, { recursive: true, force: true })
  }

  try {
    // #2074: the agent dials 127.0.0.1, so the hub binds it; on a wildcard bind another process can take 127.0.0.1 on the same port.
    const listening = await app.listen(0, '127.0.0.1')
    server = listening
    if (options.onRequest !== undefined) listening.on('request', options.onRequest)
    if (!listening.listening) await new Promise<void>((resolve, reject) => { listening.once('listening', resolve); listening.once('error', reject) })
    const address = listening.address()
    if (address === null || typeof address === 'string') throw new Error('the sandbox hub has no TCP port')
    const { port } = address
    if (picker !== undefined) {
      // docketship#2829: the repro brief preview sits ahead of the hub's own routes; see sandbox-preview.ts.
      interceptPreview(listening, {
        token: options.token,
        row: async (key) => {
          try {
            return (await app.service('api/rows').get(encodeURIComponent(key))) as PageRow
          } catch {
            return undefined
          }
        },
        github: async () => (await readGithubSnapshot(github, {}, options.now())).github,
        checkoutOf: (repo) => picker.projects?.find((p) => p.repo.toLowerCase() === repo.toLowerCase())?.dir ?? repo,
      })
    }
    const timers = { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle) }
    const checkouts = picker?.projects?.map((p) => p.dir) ?? []
    const agent = createAgent({
      hubUrl: `ws://127.0.0.1:${port}/agent-link`,
      machineId: LOCAL_MACHINE,
      agentVersion: 'sandbox',
      t3EnvironmentId: null,
      bootId: options.newId(),
      reader: createT3ThreadReader({ dbPath, now: options.now, warn: options.log }),
      commands: createT3Commands({
        client: picker === undefined ? fakeT3Client : localT3Client(dbPath, checkouts, options.now),
        newId: options.newId,
        openThread: async () => {},
        environmentId: () => null,
        // docketship#2829: a Start prepares its worktree in the fixture checkout, a git repo with one commit.
        ...(picker === undefined ? {} : { worktrees: { git: nodeGitRunner(), checkoutFor: (repo: string) => picker.projects?.find((p) => p.repo.toLowerCase() === repo.toLowerCase())?.dir, stateDir, now: () => options.now().toISOString() } }),
      }),
      ...(picker === undefined ? {} : { registry: () => [picker.graph.repo] }),
      createSocket: createWsSocketFactory(options.token),
      timers,
      log: options.log,
      pollIntervalMs: POLL_MS,
    })
    stopAgent = () => agent.stop()
    agent.start()
    const remote = picker?.remote
    if (remote !== undefined) {
      // The remote's agent runs only while the remote answers; a stopped agent closes its socket, which the hub reads as an unreachable machine.
      let running: Agent | undefined
      let probing: ReturnType<typeof setTimeout> | undefined
      let closed = false
      const makeAgent = (): Agent =>
        createAgent({
          hubUrl: `ws://127.0.0.1:${port}/agent-link`,
          machineId: remote.machineId,
          agentVersion: 'sandbox',
          t3EnvironmentId: remote.environmentId,
          bootId: options.newId(),
          reader: { read: async () => ({ threads: await remote.threads(), problem: null }) },
          commands: createT3Commands({ client: fakeT3Client, newId: options.newId, openThread: async () => {}, environmentId: () => remote.environmentId }),
          registry: () => (picker === undefined ? [] : [picker.graph.repo]),
          createSocket: createWsSocketFactory(options.token),
          timers,
          log: options.log,
          pollIntervalMs: POLL_MS,
        })
      const probe = async (): Promise<void> => {
        const up = await remote.alive().catch(() => false)
        if (closed) return
        if (up && running === undefined) {
          running = makeAgent()
          running.start()
        } else if (!up && running !== undefined) {
          running.stop()
          running = undefined
        }
        probing = setTimeout(() => void probe(), REMOTE_PROBE_MS)
      }
      await probe()
      const stopLocal = stopAgent
      stopAgent = () => {
        closed = true
        if (probing !== undefined) clearTimeout(probing)
        running?.stop()
        stopLocal?.()
      }
    }
    const expectedMachines = remote === undefined ? 1 : 2
    const deadline = options.now().getTime() + READY_TIMEOUT_MS
    while ((await link.list()).length < FIXTURE_THREADS.length || link.connected().length < expectedMachines) {
      if (options.now().getTime() > deadline) throw new Error('the sandbox agent did not report its fixture threads')
      await sleep(25)
    }
    return { url: `http://127.0.0.1:${port}`, token: options.token, stateDir, stop }
  } catch (error) {
    await stop()
    throw error
  }
}
