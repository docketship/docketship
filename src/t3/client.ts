import { z } from 'zod'
import { ports } from '../ports/index.js'
import { ProtocolMismatchError, T3Error } from './errors.js'
import { SUPPORTED_T3 } from './supported.js'
import { getOffThread } from './off-thread-get.js'
import { listScheduledTasksFromDb, withScheduledTasksFallback } from './scheduled-tasks-db.js'
import { readBody } from './read-body.js'
import { requestDeadline, T3_REQUEST_TIMEOUT_MS } from './request-deadline.js'
import * as rpc from './rpc.js'
import type { ArchiveThreadInput, CreateProjectInput, DeleteThreadInput, DismissUserInputInput, InterruptRunInput, CancelQueuedRunInput, RespondRuntimeRequestInput, LaunchThreadInput, LaunchThreadResult, SettleThreadInput, DispatchMessageInput, UnwatchPullRequestInput, DeleteScheduledTaskInput, ScheduledTaskSummary } from './rpc.js'

export const EXPECTED_PROTOCOL_VERSION = SUPPORTED_T3.protocol
const ORCHESTRATION_PROTOCOL_HEADER = 'x-t3-orchestration-protocol'

const EnvironmentSchema = z.object({
  serverVersion: z.string(),
  orchestrationProtocolVersion: z.number().int(),
  /** ENV-2 (#742): T3's own id for the environment (`ExecutionEnvironmentDescriptor.environmentId`); the thread link names it. */
  environmentId: z.string().optional(),
})

const ShellSchema = z.object({
  projects: z.array(z.object({ id: z.string(), title: z.string().optional(), workspaceRoot: z.string() })),
  threads: z.array(z.object({ id: z.string(), projectId: z.string(), worktreePath: z.string().nullable(), branch: z.string().nullish(), archivedAt: z.string().nullish(), settledAt: z.string().nullish(), lineage: z.object({ relationshipToParent: z.string().nullish(), parentThreadId: z.string().nullish() }).nullish() })),
})
export type T3Shell = z.infer<typeof ShellSchema>

/** #494: the shell fields `ShellSchema` reads; the off-thread GET drops the rest of the 3.7 MB body. */
const SHELL_FIELDS = { projects: ['id', 'title', 'workspaceRoot'], threads: ['id', 'projectId', 'worktreePath', 'branch', 'archivedAt', 'settledAt', 'lineage'] }

/**
 * ENV-2 (#742): the protocol-2 shell thread fields that decide a row's state (`OrchestrationV2ThreadShell`). `status` is `idle` for a thread with no
 * run, else the status of its latest run. The dates are ISO strings.
 */
const RemoteShellThreadSchema = z.object({
  id: z.string(),
  branch: z.string().nullish(),
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().nullish(),
  deletedAt: z.string().nullish(),
  settledAt: z.string().nullish(),
  lastVisitedAt: z.string().nullish(),
  pinnedAt: z.string().nullish(),
  autoSettleDisabledAt: z.string().nullish(),
  lineage: z.object({ parentThreadId: z.string().nullish(), relationshipToParent: z.string().nullish() }).nullish(),
  pullRequests: z.array(z.object({ repository: z.string(), number: z.number(), source: z.string() })).optional(),
  branchPullRequest: z.object({ repository: z.string(), number: z.number() }).nullish(),
  latestRunId: z.string().nullish(),
  latestRunRequestedAt: z.string().nullish(),
  status: z.string(),
  pendingRuntimeRequest: z.object({ id: z.string(), kind: z.string(), createdAt: z.string() }).nullish(),
  pendingBackgroundTasks: z.array(z.object({ taskId: z.string(), kind: z.string(), awaited: z.boolean().optional() })).optional(),
  latestVisibleMessage: z.object({ id: z.string(), role: z.string(), text: z.string(), updatedAt: z.string() }).nullish(),
  // #835: the model the thread runs on now; a T3 that does not send it leaves the key off.
  modelSelection: z.object({ instanceId: z.string(), model: z.string(), options: z.array(z.object({ id: z.string(), value: z.union([z.string(), z.boolean()]) })).optional() }).nullish(),
})
export type RemoteShellThread = z.infer<typeof RemoteShellThreadSchema>

const RemoteShellSchema = z.object({ threads: z.array(RemoteShellThreadSchema) })
type RemoteShell = z.infer<typeof RemoteShellSchema>

/**
 * docketship#847: the part of a thread's detail snapshot (`GET /api/orchestration/threads/:id`, `projection`) that tells a cancelled question. The shell lists a
 * pending runtime request only, so a cancelled one is read here: the request rows, and the `user_input_request` items that hold the question text.
 * `requestId` and `questions` stay `unknown` because the item union has other types, which this read does not look at.
 */
const RemoteThreadDetailSchema = z.object({
  projection: z.object({
    runtimeRequests: z.array(z.object({ id: z.string(), kind: z.string(), status: z.string(), createdAt: z.string(), resolvedAt: z.string().nullish() })),
    turnItems: z.array(z.object({ type: z.string(), requestId: z.unknown().optional(), questions: z.unknown().optional() })),
    // docketship#3120: the detail owns message bodies since t3code 337c5858 nulls the shell row's `latestVisibleMessage`. A T3 that sends none leaves the key off.
    messages: z.array(z.object({ id: z.string(), role: z.string(), text: z.string(), streaming: z.boolean().nullish(), createdAt: z.string(), updatedAt: z.string() })).optional(),
  }),
})
const MessageReceiptSchema = z.object({ projection: z.object({ messages: z.array(z.object({ id: z.string(), role: z.string() })) }) })
type RemoteThreadDetail = z.infer<typeof RemoteThreadDetailSchema>['projection']

const REMOTE_SHELL_FIELDS = {
  threads: ['id', 'branch', 'createdAt', 'updatedAt', 'archivedAt', 'deletedAt', 'settledAt', 'lastVisitedAt', 'pinnedAt', 'autoSettleDisabledAt', 'lineage', 'pullRequests', 'branchPullRequest', 'latestRunId', 'latestRunRequestedAt', 'status', 'pendingRuntimeRequest', 'pendingBackgroundTasks', 'latestVisibleMessage', 'modelSelection'],
}

/** #863: a thread's detail body holds every turn item (18.8 MB on Mini's longest thread), so the worker keeps only the fields `RemoteThreadDetailSchema` reads. */
const REMOTE_DETAIL_FIELDS = {
  'projection.runtimeRequests': ['id', 'kind', 'status', 'createdAt', 'resolvedAt'],
  'projection.turnItems': ['type', 'requestId', 'questions'],
  'projection.messages': ['id', 'role', 'text', 'streaming', 'createdAt', 'updatedAt'],
}

const ProjectSchema = z.object({ id: z.string(), workspaceRoot: z.string() })

export interface T3Client {
  environment(): Promise<z.infer<typeof EnvironmentSchema>>
  assertProtocol(): Promise<void>
  shell(): Promise<T3Shell>
  /** ENV-2 (#742): every live thread of this T3 with its latest run status (`GET /api/orchestration/shell`, protocol 2). Optional like `interruptRun`; `createT3Client` always defines it. */
  threadShell?(): Promise<RemoteShell>
  /** Counts local background tasks (awaited commands/monitors and open subagents; PR watches excluded) per thread id from `GET /api/orchestration/shell`, keeping only threads with count > 0. */
  backgroundTasks?(): Promise<Map<string, number>>
  /** docketship#847: one thread's runtime requests and question items (`GET /api/orchestration/threads/:id`, protocol 2). Optional like `threadShell`; `createT3Client` always defines it. */
  threadDetail?(threadId: string): Promise<RemoteThreadDetail>
  /** Reads a message id from this T3's thread projection, not the dispatch command's sequence. */
  messageReceipt?(threadId: string, messageId: string): Promise<string | null>
  /** Protocol 2: creates (or atomically reuses) a thread and starts its first turn in one call (claude-conductor (retired) picker-protocol-2.md). */
  launchThread(input: LaunchThreadInput): Promise<LaunchThreadResult>
  deleteThread(input: DeleteThreadInput): Promise<{ sequence: number }>
  settleThread(input: SettleThreadInput): Promise<{ sequence: number }>
  /** docketship#3231: `thread.unsettle`. Optional: only the settle-flag backfill sends it. */
  unsettleThread?(input: SettleThreadInput): Promise<{ sequence: number }>
  /** docketship#2148: `thread.archive`; the thread leaves its project's list in T3 and its row stays readable. Optional: a client without it archives nothing. */
  archiveThread?(input: ArchiveThreadInput): Promise<{ sequence: number }>
  /** docketship#2148: `thread.unarchive`; T3 rejects settle, unsettle, snooze and pin on an archived thread. */
  unarchiveThread?(input: ArchiveThreadInput): Promise<{ sequence: number }>
  /** PICKER-11: sends a follow-up user message (`message.dispatch`) to an existing thread. */
  dispatchMessage(input: DispatchMessageInput): Promise<{ sequence: number }>
  /** docketship#2685: `runtime-request.respond`, which answers a pending user-input request; a `message.dispatch` queues behind it and the thread never sees it. Optional like `interruptRun`; `createT3Client` always defines it. */
  respondRuntimeRequest?(input: RespondRuntimeRequestInput): Promise<{ sequence: number }>
  /** `queued-run.cancel`: removes a queued message from a thread's queue so a settle can pass. Optional like `interruptRun`; `createT3Client` always defines it. */
  cancelQueuedRun?(input: CancelQueuedRunInput): Promise<{ sequence: number }>
  /** #313: `run.interrupt { holdQueue: true }` on a run. Optional so a test double that never stops a run need not define it; `createT3Client` always does. */
  interruptRun?(input: InterruptRunInput): Promise<{ sequence: number }>
  /** docketship#2685: `thread.user-input.dismiss` for one pending question of a thread. Optional like `interruptRun`; `createT3Client` always defines it. */
  dismissUserInput?(input: DismissUserInputInput): Promise<{ sequence: number }>
  /** #533: stops T3's watch on a PR for a thread (`thread.pull-request.watch` with `watching: false`). Optional like `interruptRun`; `createT3Client` always defines it. */
  unwatchPullRequest?(input: UnwatchPullRequestInput): Promise<{ sequence: number }>
  /** #533: every scheduled task T3 holds (`scheduledTasks.list`); each names the thread it is bound to. Optional like `interruptRun`. */
  listScheduledTasks?(): Promise<ScheduledTaskSummary[]>
  /** #533: deletes one scheduled task (`scheduledTasks.delete`). Optional like `interruptRun`. */
  deleteScheduledTask?(input: DeleteScheduledTaskInput): Promise<{ id: string }>
  /** T3's `server.getHostResources`: this machine's CPU and memory. Optional like `interruptRun`; the Auto start choice falls back to counting running threads without it. */
  hostResources?(): Promise<rpc.HostResourcesSnapshot>
  /** #3353: T3's `server.getConfig`, read for each provider instance's `usageLimits`. Optional like `interruptRun`; the `t3` usage provider reads nothing without it. */
  serverConfigUsage?(): Promise<rpc.ServerConfigUsageSnapshot>
  /** CONFIG-234, #294: registers a directory as a T3 project: `project.create` on `POST /api/projects/mutate`, the route a protocol-2 T3 serves (`/api/orchestration/dispatch` answers 404 there). */
  createProject(input: CreateProjectInput): Promise<{ id: string; workspaceRoot: string }>
}

/** The ordinary T3 request: `fetch` on this thread, then the body read, both raising the T3Errors the callers match on. #860: one deadline covers both, and aborts the request. */
async function readOnThread(url: URL, method: string, headers: Record<string, string>, body: unknown, timeoutMs: number): Promise<{ ok: boolean; status: number; text: string }> {
  const deadline = requestDeadline(timeoutMs)
  try {
    let res: Response
    try {
      res = await ports().t3.fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: deadline.signal })
    } catch (cause) {
      throw new T3Error(`T3 unreachable at ${url.origin}: ${String(cause)}`, { outcome: 'unreachable' })
    }
    return { ok: res.ok, status: res.status, text: await readBody(res, url, method) }
  } finally {
    deadline.cancel()
  }
}

/** #860: `requestTimeoutMs` is the deadline of every request the client makes, HTTP and RPC socket (default `T3_REQUEST_TIMEOUT_MS`). */
/** `liveBaseUrl`, when set, is read on every request and wins over `baseUrl`: a T3 whose port changes when it restarts. */
/** #4375: `localDbPath` is set only for the T3 on this machine: when that T3 has no `scheduledTasks.list`, the task list is read from this database. A remote T3's tasks are not in it. */
export function createT3Client(opts: { baseUrl: string; liveBaseUrl?: () => string; token: string; requestTimeoutMs?: number; localDbPath?: string }): T3Client {
  const timeoutMs = opts.requestTimeoutMs ?? T3_REQUEST_TIMEOUT_MS
  const baseUrl = (): string => opts.liveBaseUrl?.() ?? opts.baseUrl
  const listOverRpc = (): Promise<ScheduledTaskSummary[]> => rpc.listScheduledTasks(baseUrl(), opts.token, opts.requestTimeoutMs)
  const { localDbPath } = opts
  async function call<T>(schema: z.ZodType<T>, path: string, options: { body?: unknown; headers?: Record<string, string>; offThread?: Record<string, string[]> } = {}): Promise<T> {
    const url = new URL(path, baseUrl())
    const method = options.body === undefined ? 'GET' : 'POST'
    const headers = { authorization: `Bearer ${opts.token}`, 'content-type': 'application/json', ...options.headers }
    const { ok, status, text } = options.offThread === undefined ? await readOnThread(url, method, headers, options.body, timeoutMs) : await getOffThread(url, headers, options.offThread, method, timeoutMs)
    if (!ok) throw new T3Error(`T3 ${method} ${url.pathname} failed: ${status} ${text.slice(0, 300)}`, { status })
    const parsed = schema.safeParse(JSON.parse(text))
    if (!parsed.success) throw new T3Error(`T3 ${url.pathname} returned an unexpected shape: ${parsed.error.message}`)
    return parsed.data
  }

  const client: T3Client = {
    environment: () => call(EnvironmentSchema, '/.well-known/t3/environment'),
    async assertProtocol() {
      const { orchestrationProtocolVersion } = await client.environment()
      if (orchestrationProtocolVersion !== EXPECTED_PROTOCOL_VERSION) {
        throw new ProtocolMismatchError(EXPECTED_PROTOCOL_VERSION, orchestrationProtocolVersion)
      }
    },
    shell: () => call(ShellSchema, '/api/orchestration/shell', { headers: { [ORCHESTRATION_PROTOCOL_HEADER]: String(EXPECTED_PROTOCOL_VERSION) }, offThread: SHELL_FIELDS }),
    threadShell: () => call(RemoteShellSchema, '/api/orchestration/shell', { headers: { [ORCHESTRATION_PROTOCOL_HEADER]: String(EXPECTED_PROTOCOL_VERSION) }, offThread: REMOTE_SHELL_FIELDS }),
    backgroundTasks: async () => {
      const shell = await call(BackgroundShellSchema, '/api/orchestration/shell', { headers: { [ORCHESTRATION_PROTOCOL_HEADER]: String(EXPECTED_PROTOCOL_VERSION) }, offThread: BACKGROUND_SHELL_FIELDS })
      const counts = new Map<string, number>()
      for (const thread of shell.threads) {
        const count = (thread.pendingBackgroundTasks ?? []).filter(isLocalBackgroundTask).length
        if (count > 0) counts.set(thread.id, count)
      }
      return counts
    },
    threadDetail: async (threadId) =>
      (await call(RemoteThreadDetailSchema, `/api/orchestration/threads/${encodeURIComponent(threadId)}`, { headers: { [ORCHESTRATION_PROTOCOL_HEADER]: String(EXPECTED_PROTOCOL_VERSION) }, offThread: REMOTE_DETAIL_FIELDS })).projection,
    messageReceipt: async (threadId, messageId) => {
      const detail = await call(MessageReceiptSchema, `/api/orchestration/threads/${encodeURIComponent(threadId)}`, { headers: { [ORCHESTRATION_PROTOCOL_HEADER]: String(EXPECTED_PROTOCOL_VERSION) }, offThread: { 'projection.messages': ['id', 'role'] } })
      return detail.projection.messages.find((message) => message.id === messageId && message.role === 'user')?.id ?? null
    },
    launchThread: (input) => rpc.launchThread(baseUrl(), opts.token, input, opts.requestTimeoutMs),
    deleteThread: (input) => rpc.deleteThread(baseUrl(), opts.token, input, opts.requestTimeoutMs),
    settleThread: (input) => rpc.settleThread(baseUrl(), opts.token, input, opts.requestTimeoutMs),
    unsettleThread: (input) => rpc.unsettleThread(baseUrl(), opts.token, input, opts.requestTimeoutMs),
    archiveThread: (input) => rpc.archiveThread(baseUrl(), opts.token, input, opts.requestTimeoutMs),
    unarchiveThread: (input) => rpc.unarchiveThread(baseUrl(), opts.token, input, opts.requestTimeoutMs),
    dispatchMessage: (input) => rpc.dispatchMessage(baseUrl(), opts.token, input, opts.requestTimeoutMs),
    respondRuntimeRequest: (input) => rpc.respondRuntimeRequest(baseUrl(), opts.token, input, opts.requestTimeoutMs),
    cancelQueuedRun: (input) => rpc.cancelQueuedRun(baseUrl(), opts.token, input, opts.requestTimeoutMs),
    interruptRun: (input) => rpc.interruptRun(baseUrl(), opts.token, input, opts.requestTimeoutMs),
    dismissUserInput: (input) => rpc.dismissUserInput(baseUrl(), opts.token, input, opts.requestTimeoutMs),
    unwatchPullRequest: (input) => rpc.unwatchPullRequest(baseUrl(), opts.token, input, opts.requestTimeoutMs),
    listScheduledTasks: localDbPath === undefined ? listOverRpc : withScheduledTasksFallback(listOverRpc, () => listScheduledTasksFromDb(localDbPath)),
    hostResources: () => rpc.getHostResources(baseUrl(), opts.token, opts.requestTimeoutMs),
    serverConfigUsage: () => rpc.getServerConfigUsage(baseUrl(), opts.token, opts.requestTimeoutMs),
    deleteScheduledTask: (input) => rpc.deleteScheduledTask(baseUrl(), opts.token, input, opts.requestTimeoutMs),
    createProject: (input) => call(ProjectSchema, '/api/projects/mutate', { body: rpc.createProjectRequest(input) }),
  }
  return client
}

const BackgroundShellSchema = z.object({
  threads: z.array(z.object({
    id: z.string(),
    pendingBackgroundTasks: z.array(z.object({ taskId: z.string(), kind: z.string(), awaited: z.boolean().optional() })).optional(),
  })),
})
const BACKGROUND_SHELL_FIELDS = { threads: ['id', 'pendingBackgroundTasks'] }

/** True when a T3 `pendingBackgroundTasks` entry holds local CPU (an awaited command/monitor or an open subagent); excludes GitHub PR watches and un-awaited background processes like dev servers. */
export function isLocalBackgroundTask(task: { taskId: string; kind: string; awaited?: boolean | undefined }): boolean {
  if (task.kind === 'subagent') return true
  if (task.taskId.startsWith('pull-request-watch:')) return false
  return task.awaited === true
}
