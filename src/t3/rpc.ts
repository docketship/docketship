import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import { Rpc, RpcClient, RpcGroup, RpcSerialization } from 'effect/unstable/rpc'
import { Socket } from 'effect/unstable/socket'
import { z } from 'zod'
import { ports } from '../ports/index.js'
import { T3Error, type T3Outcome } from './errors.js'
import { readBody } from './read-body.js'
import { requestDeadline, T3_REQUEST_TIMEOUT_MS } from './request-deadline.js'

/**
 * T3's orchestration-v2 RPC runs over `/ws` (Effect RPC, JSON serialization), not plain HTTP
 * (claude-conductor (retired) picker-protocol-2.md). `@t3tools/contracts` is private, so this is a local, minimal
 * `RpcGroup` covering only the two methods the bridge calls, matching T3's own tag strings and
 * field shapes (confirmed against ~/Sites/prs/t3code `packages/contracts/src/orchestrationV2.ts`
 * and T3's own headless script `apps/server/scripts/verify-background-live.ts`). The wire
 * protocol dispatches by tag string and schema shape, not TS module identity.
 */

const ModelSelection = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  /** T3 per-model options (`ProviderOptionSelection[]`); absent unless a caller sets one, so the wire payload of a plain Start is unchanged. */
  options: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, value: Schema.Union([Schema.String, Schema.Boolean]) }))),
})

const WorkspaceStrategy = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('existing_worktree'),
    worktreePath: Schema.String,
    branch: Schema.String,
  }),
  // #416: the project's own root, no worktree. T3's `OrchestrationV2ThreadLaunchWorkspaceStrategy` takes `branch` as optional here.
  Schema.Struct({ type: Schema.Literal('root') }),
  // ENV-3 (#743): T3 creates the worktree on its own machine. t3code's `OrchestrationV2ThreadLaunchWorkspaceStrategy` `worktree` member (orchestrationV2.ts:528-533) types `branch` and `startFromOrigin` as optional; the bridge always sends both.
  Schema.Struct({ type: Schema.Literal('worktree'), baseRef: Schema.String, branch: Schema.String, startFromOrigin: Schema.Boolean }),
])

const InitialMessage = Schema.Struct({
  messageId: Schema.String,
  text: Schema.String,
  attachments: Schema.Array(Schema.Unknown),
})

const LaunchThreadPayload = Schema.Struct({
  commandId: Schema.String,
  creationSource: Schema.Literal('server'),
  threadId: Schema.String,
  projectId: Schema.String,
  title: Schema.String,
  modelSelection: ModelSelection,
  runtimeMode: Schema.String,
  interactionMode: Schema.String,
  workspaceStrategy: WorkspaceStrategy,
  initialMessage: InitialMessage,
})

const LaunchThreadResult = Schema.Struct({
  threadId: Schema.String,
  resumed: Schema.Boolean,
  projection: Schema.Unknown,
})

const DeleteThreadCommand = Schema.Struct({
  type: Schema.Literal('thread.delete'),
  commandId: Schema.String,
  threadId: Schema.String,
})

const SettleThreadCommand = Schema.Struct({
  type: Schema.Literal('thread.settle'),
  commandId: Schema.String,
  threadId: Schema.String,
})

// docketship#3231: T3's `thread.unsettle` (orchestrationV2.ts, `OrchestrationV2Command`), which the settle-flag backfill sends to a thread the hub settled while it was marked Do not settle.
const UnsettleThreadCommand = Schema.Struct({
  type: Schema.Literal('thread.unsettle'),
  commandId: Schema.String,
  threadId: Schema.String,
  reason: Schema.Literal('user'),
})

// docketship#2148: T3's client `thread.archive` (orchestrationV2.ts, `OrchestrationV2Command`), which takes the thread out of its project's list.
const ArchiveThreadCommand = Schema.Struct({
  type: Schema.Literal('thread.archive'),
  commandId: Schema.String,
  threadId: Schema.String,
})

// docketship#2148: T3 rejects settle, unsettle, snooze and pin on an archived thread, so docketship unarchives first.
const UnarchiveThreadCommand = Schema.Struct({
  type: Schema.Literal('thread.unarchive'),
  commandId: Schema.String,
  threadId: Schema.String,
})

// PICKER-11: T3 protocol 2's `message.dispatch` (orchestrationV2.ts), the follow-up user message the bridge sends.
// `queue_after_active` starts a run at once on an idle thread (CommandPolicy.ts: no active run -> start_run).
const DispatchMessageCommand = Schema.Struct({
  type: Schema.Literal('message.dispatch'),
  createdBy: Schema.Literal('user'),
  creationSource: Schema.Literal('server'),
  commandId: Schema.String,
  threadId: Schema.String,
  messageId: Schema.String,
  text: Schema.String,
  attachments: Schema.Array(Schema.Unknown),
  dispatchMode: Schema.Struct({ type: Schema.Literal('queue_after_active') }),
  // #813: T3's `message.dispatch` takes an optional `modelSelection`; absent, the thread keeps the model it launched with.
  modelSelection: Schema.optional(ModelSelection),
})

// docketship#2685: T3's `thread.user-input.dismiss` (found in T3 Nightly's `OrchestrationV2Command`): cancels one pending user-input request, so a thread with an open question is no longer held by it.
const DismissUserInputCommand = Schema.Struct({
  type: Schema.Literal('thread.user-input.dismiss'),
  commandId: Schema.String,
  threadId: Schema.String,
  requestId: Schema.String,
})

// #313: T3 protocol 2's `run.interrupt` (reqts/row-lifecycle.md §2.1). `holdQueue` also holds queued runs and stops delegated subagents.
const InterruptRunCommand = Schema.Struct({
  type: Schema.Literal('run.interrupt'),
  commandId: Schema.String,
  threadId: Schema.String,
  runId: Schema.String,
  holdQueue: Schema.Boolean,
})

// #533: T3's `thread.pull-request.watch` with `watching: false`, the command behind the `unwatch_pull_request` tool. The key is host, repository and number.
const UnwatchPullRequestCommand = Schema.Struct({
  type: Schema.Literal('thread.pull-request.watch'),
  commandId: Schema.String,
  threadId: Schema.String,
  host: Schema.String,
  repository: Schema.String,
  number: Schema.Number,
  watching: Schema.Literal(false),
})

// docketship#2685: T3's `runtime-request.respond`, the command behind the `t3_pending_request` tool's `respond` action (t3code `orchestrationV2` command union; `answers` is keyed by question id).
const RespondRuntimeRequestCommand = Schema.Struct({
  type: Schema.Literal('runtime-request.respond'),
  commandId: Schema.String,
  threadId: Schema.String,
  requestId: Schema.String,
  answers: Schema.Record(Schema.String, Schema.String),
})

// T3's `queued-run.cancel` (t3code `orchestrationV2` command union), the command behind `t3_queue` cancel.
const CancelQueuedRunCommand = Schema.Struct({
  type: Schema.Literal('queued-run.cancel'),
  commandId: Schema.String,
  threadId: Schema.String,
  runId: Schema.String,
})

const DispatchCommandResult = Schema.Struct({
  sequence: Schema.Number,
})

const RpcFailure = Schema.Struct({
  _tag: Schema.String,
  message: Schema.optional(Schema.String),
})

const LaunchThreadRpc = Rpc.make('orchestration.launchThread', {
  payload: LaunchThreadPayload,
  success: LaunchThreadResult,
  error: RpcFailure,
})

const DispatchCommandRpc = Rpc.make('orchestration.dispatchCommand', {
  payload: Schema.Union([DeleteThreadCommand, SettleThreadCommand, UnsettleThreadCommand, ArchiveThreadCommand, UnarchiveThreadCommand, DispatchMessageCommand, InterruptRunCommand, UnwatchPullRequestCommand, RespondRuntimeRequestCommand, CancelQueuedRunCommand, DismissUserInputCommand]),
  success: DispatchCommandResult,
  error: RpcFailure,
})

// #533: T3's `scheduledTasks.list` and `scheduledTasks.delete` (the calls behind the `list_scheduled_tasks` and `delete_scheduled_task` tools). A scheduled task
// is bound to a thread by `threadId`; the schema reads only the fields the bridge needs and ignores the rest.
const ScheduledTaskSummary = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  // docketship#4458: the creator and the schedule's `type` tell a thread's check-back from a webhook task or a task the owner made.
  createdBy: Schema.optional(Schema.String),
  schedule: Schema.optional(Schema.Struct({ type: Schema.String })),
})

const ListScheduledTasksRpc = Rpc.make('scheduledTasks.list', {
  payload: Schema.Struct({}),
  success: Schema.Struct({ tasks: Schema.Array(ScheduledTaskSummary) }),
  error: RpcFailure,
})

const DeleteScheduledTaskRpc = Rpc.make('scheduledTasks.delete', {
  payload: Schema.Struct({ id: Schema.String }),
  success: Schema.Struct({ id: Schema.String }),
  error: RpcFailure,
})

// T3's `server.getHostResources`: whole-host CPU and memory, the numbers T3's own composer load balancer scores environments by.
const HostResources = Schema.Struct({
  sampledAt: Schema.Number,
  cpuUtilization: Schema.NullOr(Schema.Number),
  cpuCount: Schema.Number,
  availableMemoryBytes: Schema.Number,
  totalMemoryBytes: Schema.Number,
})
export type HostResourcesSnapshot = typeof HostResources.Type

const GetHostResourcesRpc = Rpc.make('server.getHostResources', {
  payload: Schema.Struct({}),
  success: HostResources,
  error: RpcFailure,
})

// #3353: T3's `server.getConfig`, read for `providers[].usageLimits` (and, #3448, `auth` and `message`): the usage snapshot T3 keeps for each provider instance (t3code `packages/contracts/src/providerUsageLimits.ts:13-48`,
// `server.ts:609-616`). The schema names the fields the `t3` usage provider reads and ignores the rest of the reply. docketship never sends `server.refreshProviders`, which starts a probe.
const UsageLimitsWindow = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  label: Schema.String,
  usedPercent: Schema.Number,
  resetsAt: Schema.optional(Schema.String),
})

export const ServerConfigUsage = Schema.Struct({
  providers: Schema.Array(Schema.Struct({
    instanceId: Schema.String,
    driver: Schema.String,
    displayName: Schema.optional(Schema.String),
    // The owner, 2026-11-25: whether T3 runs the instance and its state (`ServerProvider.enabled`, `status`: ready, warning, error or disabled), so Runway lists every enabled source.
    enabled: Schema.optional(Schema.Boolean),
    status: Schema.optional(Schema.String),
    // docketship#3448: the signed-in identity (`ServerProviderAuth` in t3code `server.ts`) and T3's message for an instance that is not signed in. T3 sends an absent value as null.
    auth: Schema.optional(Schema.NullOr(Schema.Struct({
      status: Schema.String,
      email: Schema.optional(Schema.NullOr(Schema.String)),
      workspaceId: Schema.optional(Schema.NullOr(Schema.String)),
      type: Schema.optional(Schema.NullOr(Schema.String)),
    }))),
    message: Schema.optional(Schema.NullOr(Schema.String)),
    usageLimits: Schema.optional(Schema.Struct({ checkedAt: Schema.optional(Schema.NullOr(Schema.String)), windows: Schema.Array(UsageLimitsWindow) })),
  })),
})
export type ServerConfigUsageSnapshot = typeof ServerConfigUsage.Type

const GetServerConfigRpc = Rpc.make('server.getConfig', {
  payload: Schema.Struct({}),
  success: ServerConfigUsage,
  error: RpcFailure,
})

const PickerRpcGroup = RpcGroup.make(LaunchThreadRpc, DispatchCommandRpc, ListScheduledTasksRpc, DeleteScheduledTaskRpc, GetHostResourcesRpc, GetServerConfigRpc)

/** A story thread names its worktree and branch; a thread with neither (#416, the theme setup thread) runs at its project's root. */
export type LaunchThreadInput = {
  commandId: string
  threadId: string
  projectId: string
  title: string
  modelSelection: { instanceId: string; model: string; options?: { id: string; value: string | boolean }[] }
  runtimeMode: string
  interactionMode: string
  messageId: string
  text: string
} & (
  | { worktreePath: string; branch: string; newWorktree?: undefined }
  | { worktreePath?: undefined; branch?: undefined; newWorktree?: undefined }
  // ENV-3 (#743): T3 creates the worktree on its own machine. Mirrors t3code's `OrchestrationV2ThreadLaunchWorkspaceStrategy` `worktree` member (orchestrationV2.ts:528-533).
  | { worktreePath?: undefined; branch?: undefined; newWorktree: { baseRef: string; branch: string; startFromOrigin: boolean } }
)

export interface LaunchThreadResult {
  threadId: string
  /** T3 atomically reused an existing thread instead of creating a new one. */
  existing?: true
}

export interface DeleteThreadInput {
  commandId: string
  threadId: string
}

export interface SettleThreadInput {
  commandId: string
  threadId: string
}

export interface ArchiveThreadInput {
  commandId: string
  threadId: string
}

function workspaceStrategyFor(input: LaunchThreadInput) {
  if (input.newWorktree !== undefined) return { type: 'worktree' as const, ...input.newWorktree }
  if (input.worktreePath !== undefined) return { type: 'existing_worktree' as const, worktreePath: input.worktreePath, branch: input.branch }
  return { type: 'root' as const }
}

/** The exact `orchestration.launchThread` wire payload for a given input. Exported for shape tests. */
export function launchThreadRequest(input: LaunchThreadInput) {
  return {
    commandId: input.commandId,
    creationSource: 'server' as const,
    threadId: input.threadId,
    projectId: input.projectId,
    title: input.title,
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: input.interactionMode,
    workspaceStrategy: workspaceStrategyFor(input),
    initialMessage: { messageId: input.messageId, text: input.text, attachments: [] as unknown[] },
  }
}

/** CONFIG-234: a T3 project for a directory, from T3's `project.create` command. */
export interface CreateProjectInput {
  commandId: string
  projectId: string
  title: string
  workspaceRoot: string
  createdAt: string
}

/** CONFIG-234: the exact `project.create` command body POSTed to `/api/projects/mutate`. Exported for shape tests. */
export function createProjectRequest(input: CreateProjectInput) {
  return {
    type: 'project.create' as const,
    commandId: input.commandId,
    projectId: input.projectId,
    title: input.title,
    workspaceRoot: input.workspaceRoot,
    createdAt: input.createdAt,
  }
}

/** PICKER-11: a follow-up user message on an existing thread. */
export interface DispatchMessageInput {
  commandId: string
  threadId: string
  messageId: string
  text: string
  /** #813: the model this turn runs with; absent, the key is left off the wire and the thread keeps its launch model. */
  modelSelection?: { instanceId: string; model: string; options?: { id: string; value: string | boolean }[] }
}

/** #313: stops a thread's run and holds its queue. */
/** A queued run to cancel (`queued-run.cancel`). */
export interface CancelQueuedRunInput {
  commandId: string
  threadId: string
  runId: string
}

export interface InterruptRunInput {
  commandId: string
  threadId: string
  runId: string
}

/** docketship#2685: answers a pending user-input request; `answers` maps each question id to its free-text answer. */
export interface RespondRuntimeRequestInput {
  commandId: string
  threadId: string
  requestId: string
  answers: Record<string, string>
}

/** docketship#2685: dismisses the pending user-input request `requestId` (T3's `runtime_request_id`) of a thread. */
export interface DismissUserInputInput {
  commandId: string
  threadId: string
  requestId: string
}

/** #533: stops T3's watch on one PR for a thread. The PR stays linked. */
export interface UnwatchPullRequestInput {
  commandId: string
  threadId: string
  repository: string
  number: number
}

/** #533: a scheduled task as `scheduledTasks.list` returns it, cut to the fields the bridge reads. */
export interface ScheduledTaskSummary {
  id: string
  title: string
  threadId: string | null
  /** docketship#4458: who created the task (`agent`, `user`, `system`). Absent when the list did not name it. */
  createdBy?: string
  /** docketship#4458: the schedule's `type` (`once`, `interval`, `fixed-time`, `webhook`). Absent when the list did not name it. */
  scheduleType?: string
}

/** docketship#4458: one task of a `scheduledTasks.list` answer, cut to the summary. */
export function summarizeScheduledTask(t: { id: string; title: string; threadId: string | null; createdBy?: string | undefined; schedule?: { type: string } | undefined }): ScheduledTaskSummary {
  return { id: t.id, title: t.title, threadId: t.threadId, ...(t.createdBy === undefined ? {} : { createdBy: t.createdBy }), ...(t.schedule === undefined ? {} : { scheduleType: t.schedule.type }) }
}

export interface DeleteScheduledTaskInput {
  id: string
}

/** #533: the exact `orchestration.dispatchCommand` wire payload for a `thread.pull-request.watch` with `watching: false`. Exported for shape tests. */
export function unwatchPullRequestRequest(input: UnwatchPullRequestInput) {
  return { type: 'thread.pull-request.watch' as const, commandId: input.commandId, threadId: input.threadId, host: 'github.com', repository: input.repository, number: input.number, watching: false as const }
}

/** The exact `orchestration.dispatchCommand` wire payload for a `thread.delete`. Exported for shape tests. */
export function deleteThreadRequest(input: DeleteThreadInput) {
  return { type: 'thread.delete' as const, commandId: input.commandId, threadId: input.threadId }
}

/** The exact `orchestration.dispatchCommand` wire payload for a `thread.settle`. Exported for shape tests. */
export function settleThreadRequest(input: SettleThreadInput) {
  return { type: 'thread.settle' as const, commandId: input.commandId, threadId: input.threadId }
}

/** docketship#3231: the exact `orchestration.dispatchCommand` wire payload for a `thread.unsettle`. Exported for shape tests. */
export function unsettleThreadRequest(input: SettleThreadInput) {
  return { type: 'thread.unsettle' as const, commandId: input.commandId, threadId: input.threadId, reason: 'user' as const }
}

/** docketship#2148: the exact `orchestration.dispatchCommand` wire payload for a `thread.archive`. Exported for shape tests. */
export function unarchiveThreadRequest(input: ArchiveThreadInput) {
  return { type: 'thread.unarchive' as const, commandId: input.commandId, threadId: input.threadId }
}

export function archiveThreadRequest(input: ArchiveThreadInput) {
  return { type: 'thread.archive' as const, commandId: input.commandId, threadId: input.threadId }
}

/** PICKER-11: the exact `orchestration.dispatchCommand` wire payload for a `message.dispatch`. Exported for shape tests. */
export function dispatchMessageRequest(input: DispatchMessageInput) {
  return {
    type: 'message.dispatch' as const,
    createdBy: 'user' as const,
    creationSource: 'server' as const,
    commandId: input.commandId,
    threadId: input.threadId,
    messageId: input.messageId,
    text: input.text,
    attachments: [] as unknown[],
    dispatchMode: { type: 'queue_after_active' as const },
    ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
  }
}

/** docketship#2685: the exact `orchestration.dispatchCommand` wire payload for a `runtime-request.respond`. Exported for shape tests. */
export function respondRuntimeRequestRequest(input: RespondRuntimeRequestInput) {
  return { type: 'runtime-request.respond' as const, commandId: input.commandId, threadId: input.threadId, requestId: input.requestId, answers: input.answers }
}

/** The exact `orchestration.dispatchCommand` wire payload for a `queued-run.cancel` (T3 rejects a settle while a user queued run exists). Exported for shape tests. */
export function cancelQueuedRunRequest(input: CancelQueuedRunInput) {
  return { type: 'queued-run.cancel' as const, commandId: input.commandId, threadId: input.threadId, runId: input.runId }
}

/** #313: the exact `orchestration.dispatchCommand` wire payload for a `run.interrupt` with `holdQueue`. Exported for shape tests. */
export function interruptRunRequest(input: InterruptRunInput) {
  return { type: 'run.interrupt' as const, commandId: input.commandId, threadId: input.threadId, runId: input.runId, holdQueue: true }
}

/** docketship#2685: the exact `orchestration.dispatchCommand` wire payload for a `thread.user-input.dismiss`. Exported for shape tests. */
export function dismissUserInputRequest(input: DismissUserInputInput) {
  return { type: 'thread.user-input.dismiss' as const, commandId: input.commandId, threadId: input.threadId, requestId: input.requestId }
}

function wsUrl(baseUrl: string, ticket: string): string {
  const origin = new URL(baseUrl)
  origin.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:'
  origin.pathname = '/ws'
  origin.search = `?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`
  return origin.toString()
}

const WsTicketSchema = z.object({ ticket: z.string() })

/** #860: the fetch and the body read share one deadline, so a host that accepts the connection and never answers ends in `timeoutMs`. */
async function mintWsTicket(baseUrl: string, token: string, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<string> {
  const url = new URL('/api/auth/websocket-ticket', baseUrl)
  const deadline = requestDeadline(timeoutMs)
  let res: Response
  let text: string
  try {
    try {
      res = await ports().t3.fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, signal: deadline.signal })
    } catch (cause) {
      throw new T3Error(`T3 unreachable at ${url.origin}: ${String(cause)}`, { cause, outcome: 'unreachable' })
    }
    text = await readBody(res, url, 'POST')
  } finally {
    deadline.cancel()
  }
  if (!res.ok) throw new T3Error(`T3 POST ${url.pathname} failed: ${res.status} ${text.slice(0, 300)}`, { outcome: 'unreachable' })
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch (cause) {
    throw new T3Error(`T3 ${url.pathname} returned invalid JSON: ${text.slice(0, 300)}`, { cause })
  }
  const parsed = WsTicketSchema.safeParse(body)
  if (!parsed.success) throw new T3Error(`T3 ${url.pathname} returned an unexpected shape: ${parsed.error.message}`)
  return parsed.data.ticket
}

/** One-shot `/ws` connection (RPC-13: no persistent connection to manage) scoped to a single program. */
function withProtocol<A>(baseUrl: string, ticket: string, program: Effect.Effect<A, unknown, RpcClient.Protocol | Scope.Scope>): Effect.Effect<A, unknown> {
  const socket = Socket.layerWebSocket(wsUrl(baseUrl, ticket)).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
  const protocol = RpcClient.layerProtocolSocket().pipe(Layer.provide(socket), Layer.provide(RpcSerialization.layerJson))
  return program.pipe(Effect.scoped, Effect.provide(protocol))
}

/**
 * `Effect.runPromise` rejects with the failure value itself, not an `Error` (`causeSquash`
 * unwraps a `Fail` cause to the raw value). `RpcFailure` is a plain `{ _tag, message }` struct
 * with no `toString`, so `String(cause)` alone silently collapses it to `"[object Object]"`.
 */
export function describeCause(cause: unknown): string {
  if (cause !== null && typeof cause === 'object' && '_tag' in cause) {
    const message = 'message' in cause && typeof cause.message === 'string' ? `: ${cause.message}` : ''
    return `${String(cause._tag)}${message}`
  }
  return String(cause)
}

/** Failure tags that mean the socket or the RPC client broke, so T3 may or may not have run the command. */
const TRANSPORT_TAG = /socket|rpcclient|transport|timeout|closed|disconnect|interrupt/i

/** True when `cause` is a failure T3 itself answered with, as opposed to a broken connection (the outcome of the command is then unknown). */
export function isDefiniteRejection(cause: unknown): boolean {
  if (cause === null || typeof cause !== 'object' || !('_tag' in cause)) return false
  return !TRANSPORT_TAG.test(String(cause._tag))
}

/**
 * docketship#1939: true when the `/ws` socket failed before `open`. The RPC client writes no frame before the socket opens, so the command never left this machine
 * (`RpcClientError: SocketOpenError: timeout waiting for "open"` left the Fix launches on two stories with no error code and no end).
 */
function isSocketNeverOpened(cause: unknown): boolean {
  if (cause === null || typeof cause !== 'object' || !('_tag' in cause) || cause._tag !== 'RpcClientError' || !('reason' in cause)) return false
  const reason = cause.reason
  return reason !== null && typeof reason === 'object' && '_tag' in reason && reason._tag === 'SocketOpenError'
}

/** The outcome a failed RPC reports: `rejected` when T3 answered with a failure, `unreachable` when the socket never opened, absent when T3 may have run the command. */
function outcomeOf(cause: unknown): { outcome?: T3Outcome } {
  if (isSocketNeverOpened(cause)) return { outcome: 'unreachable' }
  return isDefiniteRejection(cause) ? { outcome: 'rejected' } : {}
}

/** #860: the socket connect and the whole program share `timeoutMs`; on expiry Effect interrupts the program, which closes the socket. */
async function run<A>(baseUrl: string, token: string, program: Effect.Effect<A, unknown, RpcClient.Protocol | Scope.Scope>, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<A> {
  const ticket = await mintWsTicket(baseUrl, token, timeoutMs)
  const bounded = withProtocol(baseUrl, ticket, program).pipe(Effect.timeoutOrElse({ duration: timeoutMs, orElse: () => Effect.fail({ _tag: 'RpcTimeout', message: `no answer within ${timeoutMs} ms` }) }))
  try {
    return await Effect.runPromise(bounded)
  } catch (cause) {
    throw new T3Error(`T3 RPC call to ${baseUrl} failed: ${describeCause(cause)}`, { cause, ...outcomeOf(cause) })
  }
}

export async function launchThread(baseUrl: string, token: string, input: LaunchThreadInput, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<LaunchThreadResult> {
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(PickerRpcGroup)
    return yield* client['orchestration.launchThread'](launchThreadRequest(input))
  })
  const result = await run(baseUrl, token, program, timeoutMs)
  return result.resumed ? { threadId: result.threadId, existing: true } : { threadId: result.threadId }
}

export async function deleteThread(baseUrl: string, token: string, input: DeleteThreadInput, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<{ sequence: number }> {
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(PickerRpcGroup)
    return yield* client['orchestration.dispatchCommand'](deleteThreadRequest(input))
  })
  return run(baseUrl, token, program, timeoutMs)
}

export async function archiveThread(baseUrl: string, token: string, input: ArchiveThreadInput, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<{ sequence: number }> {
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(PickerRpcGroup)
    return yield* client['orchestration.dispatchCommand'](archiveThreadRequest(input))
  })
  return run(baseUrl, token, program, timeoutMs)
}

export async function unarchiveThread(baseUrl: string, token: string, input: ArchiveThreadInput, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<{ sequence: number }> {
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(PickerRpcGroup)
    return yield* client['orchestration.dispatchCommand'](unarchiveThreadRequest(input))
  })
  return run(baseUrl, token, program, timeoutMs)
}

export async function settleThread(baseUrl: string, token: string, input: SettleThreadInput, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<{ sequence: number }> {
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(PickerRpcGroup)
    return yield* client['orchestration.dispatchCommand'](settleThreadRequest(input))
  })
  return run(baseUrl, token, program, timeoutMs)
}

export async function unsettleThread(baseUrl: string, token: string, input: SettleThreadInput, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<{ sequence: number }> {
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(PickerRpcGroup)
    return yield* client['orchestration.dispatchCommand'](unsettleThreadRequest(input))
  })
  return run(baseUrl, token, program, timeoutMs)
}

export async function dispatchMessage(baseUrl: string, token: string, input: DispatchMessageInput, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<{ sequence: number }> {
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(PickerRpcGroup)
    return yield* client['orchestration.dispatchCommand'](dispatchMessageRequest(input))
  })
  return run(baseUrl, token, program, timeoutMs)
}

export async function respondRuntimeRequest(baseUrl: string, token: string, input: RespondRuntimeRequestInput, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<{ sequence: number }> {
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(PickerRpcGroup)
    return yield* client['orchestration.dispatchCommand'](respondRuntimeRequestRequest(input))
  })
  return run(baseUrl, token, program, timeoutMs)
}

export async function cancelQueuedRun(baseUrl: string, token: string, input: CancelQueuedRunInput, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<{ sequence: number }> {
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(PickerRpcGroup)
    return yield* client['orchestration.dispatchCommand'](cancelQueuedRunRequest(input))
  })
  return run(baseUrl, token, program, timeoutMs)
}

export async function dismissUserInput(baseUrl: string, token: string, input: DismissUserInputInput, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<{ sequence: number }> {
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(PickerRpcGroup)
    return yield* client['orchestration.dispatchCommand'](dismissUserInputRequest(input))
  })
  return run(baseUrl, token, program, timeoutMs)
}

export async function interruptRun(baseUrl: string, token: string, input: InterruptRunInput, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<{ sequence: number }> {
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(PickerRpcGroup)
    return yield* client['orchestration.dispatchCommand'](interruptRunRequest(input))
  })
  return run(baseUrl, token, program, timeoutMs)
}

export async function unwatchPullRequest(baseUrl: string, token: string, input: UnwatchPullRequestInput, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<{ sequence: number }> {
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(PickerRpcGroup)
    return yield* client['orchestration.dispatchCommand'](unwatchPullRequestRequest(input))
  })
  return run(baseUrl, token, program, timeoutMs)
}

export async function listScheduledTasks(baseUrl: string, token: string, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<ScheduledTaskSummary[]> {
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(PickerRpcGroup)
    return yield* client['scheduledTasks.list']({})
  })
  const result = await run(baseUrl, token, program, timeoutMs)
  return result.tasks.map(summarizeScheduledTask)
}

export async function deleteScheduledTask(baseUrl: string, token: string, input: DeleteScheduledTaskInput, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<{ id: string }> {
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(PickerRpcGroup)
    return yield* client['scheduledTasks.delete'](input)
  })
  return run(baseUrl, token, program, timeoutMs)
}

export async function getHostResources(baseUrl: string, token: string, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<HostResourcesSnapshot> {
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(PickerRpcGroup)
    return yield* client['server.getHostResources']({})
  })
  return run(baseUrl, token, program, timeoutMs)
}

/** #3353: each provider instance's usage snapshot, from T3's `server.getConfig`. */
export async function getServerConfigUsage(baseUrl: string, token: string, timeoutMs = T3_REQUEST_TIMEOUT_MS): Promise<ServerConfigUsageSnapshot> {
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(PickerRpcGroup)
    return yield* client['server.getConfig']({})
  })
  return run(baseUrl, token, program, timeoutMs)
}
