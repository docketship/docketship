import { createLoopStarter, type StartLoop } from './jittered-loop.ts'
import type { IncomingMessage, Server } from 'node:http'
import { createHash } from 'node:crypto'
import type { Duplex } from 'node:stream'
import { AgentToHubSchema, type AgentLinkThread, type AgentToHubMessage, type HubToAgentMessage, type ModelSelectionSchema, type ReplyResultSchema } from '@docketship/contracts'
import { BadRequest, Conflict, GeneralError, NotFound, Unavailable, type FeathersError } from '@feathersjs/errors'
import type { z } from 'zod'
import { WebSocket, WebSocketServer } from 'ws'
import { AgentCommandTimeout, AgentCommandUnavailable, AgentDisconnected, agentNotConnected } from './agent-command-error.ts'
import { hasToken } from './auth.ts'
import { createMachineTokens, type MachineTokens } from './machine-tokens.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { nodeClock } from '../../../src/adapters/node.ts'
import type { Clock } from '../../../src/ports/types.ts'
import type { HeldThread, ThreadStore } from './thread-store.ts'

export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000
/**
 * docketship#5321: a launch waits this long for each step it reports. The agent sends its first progress message once the worktree is ready, so the first wait covers T3's shell reads (7.6 s and 10.2 s on
 * Studio) and the git work before it; 15 of 32 launches on 2026-12-03 ran past 10 s, the longest 39.6 s. Every other command keeps `timeoutMs`.
 */
export const LAUNCH_COMMAND_TIMEOUT_MS = 90_000
/** #2260: a check runs a repo's test command, so its reply waits as long as the bridge's own post-merge claim lease (30 minutes) would. */
const CHECK_COMMAND_TIMEOUT_MS = 30 * 60_000
/** docketship#4089: how long past a verify command's own timeout the hub waits for its reply, so the agent's `timedOut` report arrives before the link gives up. */
const VERIFY_REPLY_MARGIN_MS = 60_000
/** docketship#4012: a journey run waits its turn behind the agent's other runs and then builds a checkout, so the wait matches a done-check's. */
const JOURNEY_COMMAND_TIMEOUT_MS = 30 * 60_000
const CHECK_ABORT_TIMEOUT_MS = 60_000
/** #2361: a machine op can read GitHub for every registry repo (setup detection) or wait on T3 (a theme sync), so its reply waits longer than a thread command's. */
const MACHINE_COMMAND_TIMEOUT_MS = 60_000

export const AGENT_LINK_PATH = '/agent-link'
/** #2111: socket.io's path on the hub's HTTP server; the agent link leaves upgrades under it to socket.io. */
export const LIVE_EVENTS_PATH = '/socket.io/'

export const THREAD_VERBS = ['settle', 'interrupt', 'message', 'answer', 'delete', 'open', 'restore', 'retire', 'stop-wakes', 'dismiss-question'] as const
export type ThreadVerb = (typeof THREAD_VERBS)[number]
type ReplyResult = z.infer<typeof ReplyResultSchema>
/** docketship#2231: the fields of a `launch` command the hub chooses; `v`, `kind` and `requestId` are the link's. */
export type LaunchPayload = Omit<Extract<HubToAgentMessage, { kind: 'launch' }>, 'v' | 'kind' | 'requestId'>
type ModelSelection = z.infer<typeof ModelSelectionSchema>
/** #2232: the subject's open launches a `retire` command carries. */
/** docketship#2315: the fields of a `worktree-clear` command the hub chooses. */
type WorktreeClearPayload = Omit<Extract<HubToAgentMessage, { kind: 'worktree-clear' }>, 'v' | 'kind' | 'requestId'>
/** docketship#3811: the fields of a `worktree-dirty` command the hub chooses. */
type WorktreeDirtyPayload = Omit<Extract<HubToAgentMessage, { kind: 'worktree-dirty' }>, 'v' | 'kind' | 'requestId'>
/** docketship#5328: the fields of a `worktrees-dirty` command the hub chooses. */
type WorktreesDirtyPayload = Omit<Extract<HubToAgentMessage, { kind: 'worktrees-dirty' }>, 'v' | 'kind' | 'requestId'>
/** docketship#4012: the fields of a `journey-run` command the hub chooses. */
type JourneyRunPayload = Omit<Extract<HubToAgentMessage, { kind: 'journey-run' }>, 'v' | 'kind' | 'requestId'>
/** docketship#4089: the fields of a `verify` command the hub chooses. */
type VerifyPayload = Omit<Extract<HubToAgentMessage, { kind: 'verify' }>, 'v' | 'kind' | 'requestId'>
/** #2260: the fields of a `check` command the hub chooses. */
export type CheckPayload = Omit<Extract<HubToAgentMessage, { kind: 'check' }>, 'v' | 'kind' | 'requestId'>
/** docketship#2855: the fields of a `check-abort` command the hub chooses. */
type CheckAbortPayload = Omit<Extract<HubToAgentMessage, { kind: 'check-abort' }>, 'v' | 'kind' | 'requestId'>
/** #2361: the fields of a `machine` command the hub chooses. */
type MachinePayload = Omit<Extract<HubToAgentMessage, { kind: 'machine' }>, 'v' | 'kind' | 'requestId'>
export type RetireCandidate = { threadId: string; branch: string | null; machineId?: string }
/** #2255: the PR a `stop-wakes` command limits its watch stop to. */
export type SamplesMessage = Extract<AgentToHubMessage, { kind: 'samples' }>
/** The parts one samples message carries (`resources`, `openrouter`): an agent sends one per message. */
const samplePartsOf = (message: SamplesMessage): string => Object.keys(message).filter((key) => key !== 'v' && key !== 'kind').sort().join('+')
/** How long one sample may take to store before the log names it. */
const SLOW_SAMPLE_MS = 60_000
export type StopWakesPr = { repo: string; number: number }

export interface AgentLinkOptions {
  /** #2584 P5: arms the repeating wake (random phase, jitter on each period). Default: real timers. A test passes a fake clock's starter. */
  startLoop?: StartLoop
  store: ThreadStore
  /**
   * docketship#2337: called for each thread a `changes` batch carries, with the machine's held copy before the batch applies (undefined for a thread the hub has not held) and the reported copy.
   * The hub writes the journal's inbound T3 events from it. A snapshot is not diffed: it replaces what the hub holds without reading it (#2066). A throw is logged and the batch still applies.
   */
  onThreadChange?: ((machineId: string, held: AgentLinkThread | undefined, next: AgentLinkThread) => Promise<void>) | undefined
  /**
   * docketship#2730: called with the threads a machine's agent reported in a snapshot (each part of a large one, once it is stored), and with the threads the hub already held for a machine whose agent
   * reconnected on its saved boot (a hub restart; the agent sends no snapshot then). Neither is a change `onThreadChange` sees, and a question open in them has no later change to start the answer pass.
   * A throw is logged and the snapshot or hello still applies. Threads of a machine still waiting on its snapshot are not passed.
   */
  onMachineThreads?: ((machineId: string, threads: readonly AgentLinkThread[]) => Promise<void>) | undefined
  /** Milliseconds a command waits for the agent's reply before it fails with a Timeout error. */
  timeoutMs: number
  /** docketship#5321: milliseconds a `launch` waits for the agent's reply, and again after each `launch-progress` message. Default: `LAUNCH_COMMAND_TIMEOUT_MS`. */
  launchTimeoutMs?: number
  /** docketship#4580: the timer that ends a command's wait for its reply. Default: `setTimeout`. A test passes a clock it moves, so machine load cannot end the wait. */
  commandClock?: Pick<Clock, 'setTimeout'>
  /** One line per call: a dropped message, a refused connection. */
  log: (message: string) => void
  /** A fresh requestId per command. */
  newId: () => string
  /** Milliseconds since the epoch; the disconnect clock. Default `Date.now`. */
  now?: () => number
  /** Milliseconds a machine may stay disconnected before the hub drops its threads. Default 7 days. */
  forgetAfterMs?: number
  /** Milliseconds between two requests for a fresh snapshot from one machine. Default 30 seconds. */
  resyncMinMs?: number
  /** Whether the story of a thread is parked for a decision, from the hub's mirror; undefined when it cannot tell. The `settle` command carries the answer, and an agent that gets none archives nothing. */
  parkedFor?: (threadId: string) => Promise<boolean | undefined>
  /** Whether docketship launched a thread, from the hub's merged launch ledger; undefined when it cannot tell. The `settle` command carries the answer, and an agent that gets none archives nothing. */
  launchedFor?: (threadId: string) => Promise<boolean | undefined>
  /**
   * docketship#2700: the threads whose open question an answer pass holds. `list()` reports each of them with `openUserInput: null`, so the rows and the runners read the running thread, not a question for the owner.
   * `get` and the commands read the held thread, so a reply still finds the question and goes out as `answer`. `version` is part of `version()`, so a cached row reads the change.
   */
  answering?: { has(threadId: string): boolean; version(): number }
  /**
   * docketship#3446: the threads the hub parked (`park-waiting.ts`). `list()` gives each its stored question back, so the rows, the needs-you card and the automation rules read a parked thread as still asking the owner.
   * `get` and the commands read the held thread, so a reply goes out as a message that resumes the session. `version` is part of `version()`.
   */
  parked?: { overlay<T extends AgentLinkThread>(thread: T): T; version(): number }
  /** #2631: called after a machine's report changed, a machine connected or disconnected, or a machine's reports were dropped: what the live feed's health and rows read from the link. A throw is ignored. */
  onChange?: () => void
  /** docketship#3154: the per-machine agent tokens a pairing code redeems to. Default: an in-memory store, so the tokens last as long as this process. */
  machineTokens?: MachineTokens
  /** How long one sample may take to store before the log names it; default 60 s. */
  slowSampleMs?: number
  /** #2364: stores the samples a machine's agent sent. Absent: the welcome does not list `samples`, so an agent sends none. A rejection is logged. */
  onSamples?: (machineId: string, samples: SamplesMessage) => Promise<void>
  /**
   * docketship#5006: the heartbeat. Every `intervalMs` the hub pings each agent socket; a socket that has sent no message and no pong for `limitMs` is closed, which records the machine as disconnected.
   * A sleeping machine's socket stays open at the TCP level, so without it the machine reads as connected and every command to it waits out its timeout. Default 15 s and 45 s.
   */
  heartbeat?: { intervalMs: number; limitMs: number }
  /** docketship#3345: the one salt this hub gives every agent, sent in each welcome. Undefined (or a read that rejects, which is logged) sends the welcome without a salt. */
  usageSalt?: () => Promise<string | undefined>
}

const DEFAULT_HEARTBEAT = { intervalMs: 15_000, limitMs: 45_000 }
/** docketship#5006: how long the hub remembers a timed-out launch, so the agent's late reply can still be recorded. */
const LATE_REPLY_TTL_MS = 15 * 60_000
const DEFAULT_FORGET_AFTER_MS = 7 * 24 * 60 * 60_000
const SWEEP_EVERY_MS = 10 * 60_000
/** The period of the saved-reports reload after a failed first load (docketship#2909). With the loop's jitter, a wake lands within 18 s, so a store that answers is read inside 36 s. */
const RELOAD_SAVED_EVERY_MS = 15_000
/** The least time between two requests for a fresh snapshot from one machine: a resent snapshot of a busy machine takes seconds to arrive and apply, and a store that is down would otherwise loop. */
const DEFAULT_RESYNC_MIN_MS = 30_000

/** A machine's picker.db as its agent reported it (#2072): the fields of a `registry` message, each defaulting to empty. */
export interface ReportedLedger {
  launches: ReadonlyArray<Record<string, unknown>>
  adopted: Readonly<Record<string, string>>
  snoozes: ReadonlyArray<Record<string, unknown>>
  automation: ReadonlyArray<Record<string, unknown>>
}

/** What one connected machine's agent reported (#2072): its registry's GitHub repos and, when it could read picker.db, its ledger. */
export interface ReportedMachine {
  machineId: string
  registry: readonly string[]
  ledger?: ReportedLedger
}

/** What the `threads` service needs from the link. */
export interface ThreadsPort {
  list(): Promise<HeldThread[]>
  /** Moves whenever a machine's threads are written; see `ThreadStore.version`. */
  version(): number
  /** The thread, or undefined when no machine holds it. Rejects with a Conflict naming the machines when two hold the same id. */
  get(threadId: string): Promise<HeldThread | undefined>
  /** Sends the command to the agent holding the thread and resolves with its reply's result. Rejects with a Feathers error. */
  command(threadId: string, verb: ThreadVerb, text?: string, modelSelection?: ModelSelection, candidates?: readonly RetireCandidate[], pr?: StopWakesPr, rule?: string): Promise<ReplyResult>
}

/** docketship#3: the lookup of the hub's named API tokens, as `ApiTokens.lookup` answers it. */
type NamedTokenLookup = (presented: string) => Promise<{ id: string; scope: 'read' | 'write' } | undefined>

export interface AgentLink extends ThreadsPort {
  /** Accepts agent WebSocket connections on `/agent-link` of `server`, for clients that present `token`. docketship#3: a `write` named API token that `namedTokens` looks up opens the link too; a `read` token does not. */
  attach(server: Server, token: string, namedTokens?: NamedTokenLookup): void
  /** docketship#3: terminates every socket opened with the named API token `id`, so revoking the token in Settings disconnects its machine. Other machines keep their connections. Returns how many sockets ended. */
  revokeApiToken(id: string): number
  /** docketship#3154: a new agent token that belongs to one machine; the first machine to connect with it owns it. */
  mintMachineToken(): Promise<string>
  /**
   * docketship#3154: deletes every token bound to `machineId` and terminates that machine's sockets (the connected one and any opened with a revoked token). Other machines keep their connections.
   * `tokens` is how many tokens were deleted. A machine on the hub's shared token holds none, so its socket ends and it can reconnect.
   */
  revokeMachine(machineId: string): Promise<{ tokens: number; disconnected: boolean }>
  /** docketship#3154: true when `presented` is a per-machine token the hub still holds. The `/api` bearer check accepts it, because a joined machine's CLIs send the same token to `/api`. */
  acceptsMachineToken(presented: string): Promise<boolean>
  /** docketship#3154: whether the machine's agent is connected and how many tokens are bound to it. */
  machineStatus(machineId: string): Promise<{ connected: boolean; tokens: number }>
  /** docketship#3321: whole seconds since the hub last received a message from the machine's agent (a reply counts), or since the machine's socket last closed when the hub has heard nothing since it started; null for a machine the hub has no time for. */
  lastSeenAgeS(machineId: string): Promise<number | null>
  /** Terminates every agent connection and fails every pending command. Each connected machine's disconnect is written before `close` returns; `settled()` waits for those writes. */
  close(): void
  /** docketship#5006: resolves once every disconnect write the link started has finished. The hub awaits it before it closes the store. Never rejects. */
  settled(): Promise<void>
  /** Drops the machines that have been disconnected for `forgetAfterMs`. A machine the store holds with no connection and no recorded disconnect (the hub restarted while it was connected) counts as disconnected from the first sweep. */
  sweep(): Promise<void>
  /** What each connected machine reported, in the order the machines first reported. A machine that disconnects stays, with its last report, while its threads stay stale; the sweep that forgets the machine drops it. */
  reported(): ReportedMachine[]
  /** Moves whenever `reported()` would return something different. */
  reportedVersion(): number
  /** Resolves once the reports saved before this hub started are loaded into `reported()`; a runner that dedupes on the merged ledger waits for it. Never rejects. */
  ready(): Promise<void>
  /** The machines whose agent holds an open connection now. */
  connected(): string[]
  /**
   * docketship#5307: whether a launch on `machineId` can reach T3. When that machine's agent is connected, its latest `health` message decides (true until one says otherwise); when it is not
   * connected or `machineId` is undefined, true when some connected machine's agent last reported that its T3 answers.
   */
  t3Answers(machineId: string | undefined): boolean
  /**
   * docketship#2231: sends a `launch` command to `machineId`'s agent and resolves with its reply's result (the new thread id and launch record). Each call carries its own requestId, so a repeat
   * after a refusal is a new command to the agent. Rejects with Unavailable when the machine's agent is not connected, and otherwise as `command` does.
   */
  /** `requestId` is the command's id, which the agent and T3 answer once: a repeat joins the launch the agent still runs, or gets its answer (docketship#4405). Absent: a fresh one. */
  launchOn(machineId: string, payload: LaunchPayload, onProgress?: (step: 'worktree' | 'thread') => void, requestId?: string, onLate?: (result: ReplyResult) => void | Promise<void>): Promise<ReplyResult>
  /** docketship#2260: sends a `check` command to `machineId`'s agent and resolves with its reply's result (`check` holds the run's report). Waits `timeoutMs` (default 30 minutes) for the reply. Rejects with Unavailable when the agent is not connected, and otherwise as `command` does. */
  checkOn(machineId: string, payload: CheckPayload, timeoutMs?: number): Promise<ReplyResult>
  /** docketship#2855: sends a `check-abort` command to `machineId`'s agent, which aborts the done-check run the payload names. Waits `timeoutMs` (default 1 minute) for the reply. Rejects with Unavailable when the agent is not connected, and otherwise as `command` does. */
  checkAbortOn(machineId: string, payload: CheckAbortPayload, timeoutMs?: number): Promise<ReplyResult>
  /** docketship#2361: sends a `machine` command to `machineId`'s agent and resolves with its reply's result (`machine` holds the op's answer body). Waits `timeoutMs` (default 60 seconds). Rejects with Unavailable when the agent is not connected, and otherwise as `command` does. */
  machineOn(machineId: string, payload: MachinePayload, timeoutMs?: number): Promise<ReplyResult>
  /** docketship#2315: sends a `worktree-clear` command to `machineId`'s agent and resolves with its reply's result (`worktreeClear` is true when the path holds no directory git does not register). Rejects with Unavailable when the agent is not connected, and otherwise as `command` does. */
  worktreeClearOn(machineId: string, payload: WorktreeClearPayload): Promise<ReplyResult>
  /** docketship#4012: sends a `journey-run` command to `machineId`'s agent and resolves with its reply's result (`journey` is the run). Rejects with Unavailable when the agent is not connected, NotFound for a journey the feature map at the sha does not hold, and otherwise as `command` does. */
  journeyRunOn(machineId: string, payload: JourneyRunPayload, timeoutMs?: number): Promise<ReplyResult>
  /** docketship#3811: sends a `worktree-dirty` command to `machineId`'s agent and resolves with its reply's result (`worktreeDirty` is true when the worktree that holds the branch has uncommitted edits). Rejects with Unavailable when the agent is not connected, and otherwise as `command` does. */
  worktreeDirtyOn(machineId: string, payload: WorktreeDirtyPayload): Promise<ReplyResult>
  /** docketship#5328: sends a `worktrees-dirty` command to `machineId`'s agent and resolves with its reply's result (`dirtyBranches` lists the asked branches whose worktree has uncommitted edits). */
  worktreesDirtyOn(machineId: string, payload: WorktreesDirtyPayload): Promise<ReplyResult>
  /** docketship#4089: sends a `verify` command to `machineId`'s agent and resolves with its reply's result (`verify` is the run: exit code, head sha and output tail). The wait is `timeoutMs`, which should outlast the command's own timeout. Rejects with Unavailable when the agent is not connected, and with its error code (`not-found` for a branch no worktree holds) otherwise. */
  verifyOn(machineId: string, payload: VerifyPayload, timeoutMs?: number): Promise<ReplyResult>
  /**
   * docketship#2256: sends a `message` command that carries the hub's own command and message ids, to the agent holding the thread. A repeat with the same ids is the same T3 dispatch.
   * Rejects as `command` does.
   */
  message(threadId: string, input: MessageInput): Promise<void>
  /**
   * docketship#2428: asks the agent holding the thread for the id of the user message T3 holds for `messageId`; null when T3 holds none. Rejects with NotFound for a thread no agent holds,
   * with Unavailable when the agent is not connected or does not name `receipt` in its hello (an agent that predates it), and otherwise as `command` does.
   */
  receipt(threadId: string, messageId: string): Promise<string | null>
  /**
   * docketship#4221 (reqts/lessons.md § Curator, step 1): asks the agent holding the thread for the thread's digest and returns that string (empty when the thread has nothing to learn from). It is the curator's `digest` port.
   * Rejects with NotFound for a thread no agent holds, with Unavailable when the agent is not connected or does not name `digest` in its hello, and otherwise as `command` does; the curator leaves its run pending on any of them.
   */
  digest(threadId: string): Promise<string>
  /** docketship#2260: whether `machineId`'s last `hello` named `kind` in its `commandKinds`. An agent that predates the field names none, so the hub sends it none of them. */
  serves(machineId: string, kind: string): boolean
  /** docketship#2231: the machine whose last `hello` carried this T3 environment id, connected or not, or undefined when no agent reported it; `launchOn` answers Unavailable for one that is not connected. */
  machineOfEnvironment(environmentId: string): string | undefined
  /** docketship#2161: each machine's T3 environment id as its last `hello` carried it; a machine whose T3 had none is absent. The T3 link of a thread on a machine is built from its id. */
  t3EnvironmentIds(): Record<string, string>
  /** docketship#2687: the connected machine whose last `hello` carried this tailnet address, or undefined. */
  machineForAddress(address: string): string | undefined
  /** docketship#2687: each machine's tailnet addresses as its last `hello` carried them; a machine that reported none is absent. */
  tailnetAddresses(): Record<string, string[]>
  /** docketship#3686: the `cli.js` path `machineId`'s last `hello` carried, or undefined for a machine that reported none (an agent that predates the field). */
  cliPathOf(machineId: string): string | undefined
  /**
   * docketship#2687: `open` for a viewer at `viewerAddress`. When the address belongs to a connected machine, that machine's agent opens the thread (with the holder's T3 environment id, so
   * its T3 links to the holder's environment); otherwise the holder's agent opens it, and the hub logs the fallback once per address. Rejects as `command` does.
   */
  openFrom(threadId: string, viewerAddress: string | undefined): Promise<ReplyResult>
}

interface Pending {
  socket: WebSocket
  resolve(result: ReplyResult): void
  reject(error: FeathersError): void
  /** Cancels the timer that ends this command's wait for its reply. */
  cancelWait: () => void
  /** docketship#4343: a `launch` sets this; each `launch-progress` message restarts the wait with it. */
  rearm?: (() => void) | undefined
  /** docketship#2292: told each step a `launch` reaches. */
  progress?: ((step: 'worktree' | 'thread') => void) | undefined
}

/** docketship#5006: a command whose wait ended before the agent replied. The reply can still arrive; `onLate` records what it carries. */
interface LateReply {
  socket: WebSocket
  command: string
  until: number
  onLate: (result: ReplyResult) => void | Promise<void>
}

const errorFor = (code: 'not-found' | 't3-unreachable' | 'invalid' | 'conflict' | 'internal', message: string, outcome?: 'rejected' | 'unreachable' | 'unknown'): FeathersError => {
  // docketship#2292: T3's outcome rides on the error's `data`, for the launch verbs that record a rejection.
  const data = outcome === undefined ? undefined : { outcome }
  switch (code) {
    case 'not-found':
      return new NotFound(message, data)
    case 'invalid':
      return new BadRequest(message, data)
    case 'conflict':
      return new Conflict(message, data)
    case 't3-unreachable':
      return new Unavailable(message, data)
    case 'internal':
      return new GeneralError(message, data)
  }
}

const messageFor = (verb: ThreadVerb, requestId: string, threadId: string, text: string | undefined, parked?: boolean, launched?: boolean, modelSelection?: ModelSelection, candidates?: readonly RetireCandidate[], pr?: StopWakesPr, rule?: string): HubToAgentMessage => {
  switch (verb) {
    case 'message':
      return { v: 1, kind: 'message', requestId, threadId, text: text ?? '', ...(modelSelection === undefined ? {} : { modelSelection }) }
    case 'answer':
      return { v: 1, kind: 'answer', requestId, threadId, text: text ?? '' }
    case 'settle':
      return { v: 1, kind: 'settle', requestId, threadId, ...(parked === undefined ? {} : { parked }), ...(launched === undefined ? {} : { launched }), ...(rule === undefined ? {} : { rule }) }
    case 'interrupt':
      return { v: 1, kind: 'interrupt', requestId, threadId }
    case 'delete':
      return { v: 1, kind: 'delete', requestId, threadId }
    case 'open':
      return { v: 1, kind: 'open', requestId, threadId }
    case 'restore':
      return { v: 1, kind: 'restore', requestId, threadId }
    case 'stop-wakes':
      return { v: 1, kind: 'stop-wakes', requestId, threadId, ...(pr === undefined ? {} : { pr }) }
    case 'dismiss-question':
      return { v: 1, kind: 'dismiss-question', requestId, threadId }
    case 'retire':
      return { v: 1, kind: 'retire', requestId, threadId, ...(candidates === undefined ? {} : { candidates: [...candidates] }) }
  }
}

export function createAgentLink(options: AgentLinkOptions): AgentLink {
  const { store, log } = options
  const wss = new WebSocketServer({ noServer: true })
  const connections = new Map<string, WebSocket>()
  /** docketship#3321: the time of the latest message each machine's agent sent since this hub started. */
  const lastSeen = new Map<string, number>()
  /** docketship#5307: the machines whose agent's latest `health` message said its T3 does not answer. A new hello clears the machine until its agent reports again. */
  const t3Down = new Set<string>()
  const machineTokens = options.machineTokens ?? createMachineTokens(createMemoryStateStore())
  // docketship#3154: the sockets opened with each per-machine token, by token id, so a revoke ends them even before their hello names the machine.
  const tokenOfSocket = new WeakMap<WebSocket, string>()
  const socketsOfToken = new Map<string, Set<WebSocket>>()
  // docketship#3: the sockets opened with each named API token, by the token's id. A named token binds no machine, so a revoke ends exactly these sockets.
  const socketsOfApiToken = new Map<string, Set<WebSocket>>()
  const now = options.now ?? ((): number => Date.now())
  const commandClock = options.commandClock ?? nodeClock
  const forgetAfterMs = options.forgetAfterMs ?? DEFAULT_FORGET_AFTER_MS
  const resyncMinMs = options.resyncMinMs ?? DEFAULT_RESYNC_MIN_MS
  let stopSweep: (() => void) | undefined
  const pending = new Map<string, Pending>()
  /** docketship#5006: timed-out commands that asked for their late reply, by requestId. Entries end with their socket and after `LATE_REPLY_TTL_MS`. */
  const lateReplies = new Map<string, LateReply>()
  /** docketship#5006: the disconnect writes in flight, so shutdown can wait for them before the store closes. */
  const disconnectWrites = new Set<Promise<void>>()
  /** docketship#5006: the time each socket last sent a message or a pong. */
  const heardAt = new WeakMap<WebSocket, number>()
  let stopHeartbeat: (() => void) | undefined
  const heartbeat = options.heartbeat ?? DEFAULT_HEARTBEAT
  const reports = new Map<string, ReportedMachine>()
  let reportVersion = 0
  const changed = (): void => {
    try {
      options.onChange?.()
    } catch {
      // The live feed's wake is not the link's business.
    }
  }
  const t3Environments = new Map<string, string>()
  const addresses = new Map<string, string[]>()
  const cliPaths = new Map<string, string>()
  const fallbackLogged = new Set<string>()
  const commandKinds = new Map<string, ReadonlySet<string>>()
  /** A report's identity: the SHA-256 of its JSON, so the link compares two reports without keeping either one's JSON (a machine's report is megabytes). */
  const digestOf = (next: ReportedMachine): string => createHash('sha256').update(JSON.stringify(next)).digest('hex')
  /** The digest of the report held in `reports`, and of the one the store last saved, per machine. */
  const heldDigests = new Map<string, string>()
  const savedDigests = new Map<string, string>()
  /**
   * Stores a machine's report; the version moves only when the report differs from the one held, so a repeated report changes no row. A report the store does not hold yet is saved,
   * so a hub restart reads it back. A failed save is logged, the report stays in memory, and the next identical report saves it again.
   */
  const report = async (machineId: string, next: ReportedMachine): Promise<void> => {
    const digest = digestOf(next)
    if (heldDigests.get(machineId) !== digest) {
      reports.set(machineId, next)
      heldDigests.set(machineId, digest)
      reportVersion += 1
      changed()
    }
    if (savedDigests.get(machineId) === digest) return
    try {
      await store.saveReport(next)
      savedDigests.set(machineId, digest)
    } catch (error) {
      log(`agent link: report of ${machineId} not saved: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  /** The reports saved by an earlier hub process. A machine's report that arrived first wins, and a report whose machine the store no longer holds is not loaded. */
  const loadSaved = async (): Promise<void> => {
    const [saved, machines] = await Promise.all([store.reports(), store.machineIds()])
    let added = false
    for (const next of saved) {
      if (reports.has(next.machineId) || !machines.includes(next.machineId)) continue
      const digest = digestOf(next)
      reports.set(next.machineId, next)
      heldDigests.set(next.machineId, digest)
      savedDigests.set(next.machineId, digest)
      reportVersion += 1
      added = true
    }
    if (added) changed()
  }
  /** docketship#2909: a load that failed (the store did not answer) repeats every RELOAD_SAVED_EVERY_MS until one read answers, so a hub that started before its store still holds the saved reports. `close` stops it. */
  let stopReload: (() => void) | undefined
  let closed = false
  const loaded: Promise<void> = loadSaved().catch((error: unknown) => {
    log(`agent link: saved reports not loaded, trying again every ${RELOAD_SAVED_EVERY_MS / 1000} s: ${error instanceof Error ? error.message : String(error)}`)
    if (closed) return
    const stop = (options.startLoop ?? createLoopStarter())(async () => {
      try {
        await loadSaved()
      } catch {
        return
      }
      log('agent link: saved reports loaded')
      stop()
    }, RELOAD_SAVED_EVERY_MS)
    stopReload = stop
  })

  /** When the hub last asked each machine for a fresh snapshot (`resume` after seq 0), and the timer that asks again once the wait ends. */
  const resyncAsked = new Map<string, number>()
  const resyncTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Forgets the wait for `machineId`: a new hello, a completed snapshot or the machine being forgotten ends the need to ask again. */
  /** docketship#2730: runs `onMachineThreads` for threads the hub now holds as current. A throw is logged, never raised: the snapshot or hello that led here is already applied. */
  const machineThreads = async (machineId: string, read: () => Promise<readonly AgentLinkThread[]>): Promise<void> => {
    try {
      await options.onMachineThreads?.(machineId, await read())
    } catch (error) {
      log(`agent link: machine ${machineId}'s held threads not scanned: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const clearResync = (machineId: string): void => {
    resyncAsked.delete(machineId)
    const timer = resyncTimers.get(machineId)
    if (timer !== undefined) clearTimeout(timer)
    resyncTimers.delete(machineId)
  }
  /**
   * Asks the agent to resend its whole snapshot, at most once per `resyncMinMs`. A request inside the wait arms one timer that asks again when the wait ends, so a machine that
   * sends nothing more (or whose answer was lost) still recovers. `clearResync` cancels both.
   */
  const askForSnapshot = (socket: WebSocket, machineId: string, why: string): void => {
    const last = resyncAsked.get(machineId)
    if (last !== undefined && now() - last < resyncMinMs) {
      if (resyncTimers.has(machineId)) return
      const timer = setTimeout(() => {
        resyncTimers.delete(machineId)
        const current = connections.get(machineId)
        if (current === undefined || current !== socket || current.readyState !== WebSocket.OPEN) return
        askForSnapshot(current, machineId, `${why}, asked again after the wait`)
      }, Math.max(0, resyncMinMs - (now() - last)))
      timer.unref()
      resyncTimers.set(machineId, timer)
      return
    }
    resyncAsked.set(machineId, now())
    log(`agent link: asking machine ${machineId} for a fresh snapshot (${why})`)
    send(socket, { v: 1, kind: 'resume', afterSeq: 0 })
  }

  /** #2066: a machine's snapshot in progress: its seq, the next part expected, and the ids the parts so far carried. `ignored` skips the parts of a snapshot older than the one held. */
  const partials = new Map<string, { seq: number; next: number; ids: Set<string>; ignored: boolean }>()

  const send = (socket: WebSocket, message: HubToAgentMessage): void => socket.send(JSON.stringify(message))

  /** The time goes into the store, so a hub restart does not restart the clock; the machine's threads list as stale from here. */
  const recordDisconnect = (machineId: string): void => {
    // The store is called before the first await, so a caller that closes the store right after `close()` returns still finds it open.
    const write: Promise<void> = (async () => {
      try {
        await store.setDisconnected(machineId, now())
      } catch (error: unknown) {
        log(`agent link: disconnect of ${machineId} not recorded: ${error instanceof Error ? error.message : String(error)}`)
      }
    })().finally(() => void disconnectWrites.delete(write))
    disconnectWrites.add(write)
  }

  /** docketship#5006: pings every open agent socket and closes one that has been silent for the limit; its `close` handler records the machine as disconnected. */
  const beat = (): void => {
    for (const socket of wss.clients) {
      if (socket.readyState !== WebSocket.OPEN) continue
      const heard = heardAt.get(socket) ?? now()
      if (now() - heard > heartbeat.limitMs) {
        log(`agent link: no pong for ${now() - heard} ms; connection closed`)
        socket.terminate()
        continue
      }
      try {
        socket.ping()
      } catch {
        socket.terminate()
      }
    }
  }

  const failPending = (socket: WebSocket, error: () => FeathersError): void => {
    for (const [requestId, entry] of pending) {
      if (entry.socket !== socket) continue
      entry.cancelWait()
      pending.delete(requestId)
      entry.reject(error())
    }
  }

  async function onAgentMessage(socket: WebSocket, session: { machineId: string | null }, message: AgentToHubMessage): Promise<void> {
    if (session.machineId !== null) lastSeen.set(session.machineId, now())
    if (message.kind === 'hello') {
      if (session.machineId !== null) {
        log(`agent link: second hello from machine ${session.machineId} dropped`)
        return
      }
      // docketship#3154: a socket opened with a per-machine token may name only the machine that token belongs to; the first hello binds an unbound token.
      const tokenId = tokenOfSocket.get(socket)
      if (tokenId !== undefined && !(await machineTokens.bind(tokenId, message.machineId))) {
        const revoked = (await machineTokens.get(tokenId)) === undefined
        log(`agent link: ${revoked ? 'revoked token' : `token of another machine used for ${message.machineId}`}; connection closed`)
        socket.close(1008, revoked ? 'token revoked' : 'token belongs to another machine')
        return
      }
      session.machineId = message.machineId
      lastSeen.set(message.machineId, now())
      partials.delete(message.machineId)
      clearResync(message.machineId)
      await loaded
      // docketship#2924: a socket that closed during the wait never reached `connections`, so its `close` handler removed nothing. Registering it now would keep a dead socket in the list,
      // end a live socket of the same machine, and hide the machine from the sweep. The store still holds the machine, so the sweep records its disconnect and later forgets it.
      if (socket.readyState !== WebSocket.OPEN) {
        if ((await store.meta(message.machineId)) === undefined) await store.retain(message.machineId, { bootId: message.bootId, lastSeq: 0, stale: true })
        return
      }
      // The shared token covers every agent that joined by hand, so any holder of it can claim any machineId; the newer socket wins and the older one is terminated.
      const previous = connections.get(message.machineId)
      if (previous !== undefined && previous !== socket) previous.terminate()
      connections.set(message.machineId, socket)
      t3Down.delete(message.machineId)
      changed()
      commandKinds.set(message.machineId, new Set(message.commandKinds ?? []))
      // docketship#2292: an agent that serves `welcome` is told which optional messages this hub accepts; an older agent is sent nothing it would log as invalid.
      if (message.commandKinds?.includes('welcome') === true) {
        // docketship#3345: a store that cannot answer sends the welcome without a salt; the agent then keys with its own `usage-salt` file.
        const usageSalt = await options.usageSalt?.().catch((error: unknown) => {
          log(`agent link: usage salt not read: ${error instanceof Error ? error.message : String(error)}`)
          return undefined
        })
        send(socket, { v: 1, kind: 'welcome', accepts: options.onSamples === undefined ? ['launch-progress'] : ['launch-progress', 'samples'], ...(usageSalt === undefined ? {} : { usageSalt }) })
      }
      if (message.t3EnvironmentId === null) t3Environments.delete(message.machineId)
      else t3Environments.set(message.machineId, message.t3EnvironmentId)
      if (message.tailnetAddresses === undefined || message.tailnetAddresses.length === 0) addresses.delete(message.machineId)
      else addresses.set(message.machineId, [...message.tailnetAddresses])
      if (message.cliPath === undefined) cliPaths.delete(message.machineId)
      else cliPaths.set(message.machineId, message.cliPath)
      const known = await store.meta(message.machineId)
      if (known !== undefined && known.bootId === message.bootId) {
        await store.setDisconnected(message.machineId, null)
        send(socket, { v: 1, kind: 'resume', afterSeq: known.lastSeq })
        // The hub restarted around a running agent: the threads it saved are the agent's state as of `known.lastSeq`, and a replay (if any) follows as `changes`.
        if (options.onMachineThreads !== undefined && !known.stale) await machineThreads(message.machineId, async () => (await store.machine(message.machineId))?.threads ?? [])
      } else {
        // A new agent process: the previous boot's threads stay, marked stale, until this boot's snapshot replaces them. The threads are not read here (#2066).
        await store.retain(message.machineId, { bootId: message.bootId, lastSeq: 0, stale: true })
      }
      // A reconnect keeps the ledger the machine last reported until its next `registry` message replaces it. The report is saved after the store holds the machine, so no report outlives its machine.
      if (message.registry !== undefined) {
        const ledger = reports.get(message.machineId)?.ledger
        await report(message.machineId, { machineId: message.machineId, registry: message.registry, ...(ledger === undefined ? {} : { ledger }) })
      }
      return
    }
    const machineId = session.machineId
    if (machineId === null) {
      log(`agent link: ${message.kind} before hello dropped`)
      return
    }
    if (message.kind === 'registry') {
      // An absent `registry` means the agent could not read it this time: the list held stays. The same goes for the ledger fields when picker.db could not be read.
      await loaded
      const held = reports.get(machineId)
      const registry = message.registry ?? held?.registry ?? []
      const ledger: ReportedLedger | undefined =
        message.launches === undefined && message.adopted === undefined && message.snoozes === undefined && message.automation === undefined
          ? held?.ledger
          : { launches: message.launches ?? [], adopted: message.adopted ?? {}, snoozes: message.snoozes ?? [], automation: message.automation ?? [] }
      await report(machineId, { machineId, registry, ...(ledger === undefined ? {} : { ledger }) })
      return
    }
    if (message.kind === 'samples') {
      // #2364: a sample is stored whole; one that fails to store is logged, and the next sample goes the same way.
      try {
        await options.onSamples?.(machineId, message)
      } catch (error) {
        log(`agent link: ${machineId}'s samples not stored: ${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    // The machine's threads are never read here: a snapshot replaces them, a batch applies to them in the store, and nothing else needs them.
    const held = await store.meta(machineId)
    if (held === undefined) return
    switch (message.kind) {
      case 'snapshot':
        // A connect snapshot older than what this boot already reported is a late duplicate; a resume-gap snapshot is the agent's answer to a resume and always replaces.
        if (message.reason === 'connect' && !held.stale && message.seq < held.lastSeq) {
          log(`agent link: snapshot seq ${message.seq} below held seq ${held.lastSeq} from machine ${machineId} ignored`)
          return
        }
        await store.replace(machineId, { bootId: held.bootId, lastSeq: message.seq, stale: false, threads: message.threads })
        clearResync(machineId)
        await dropShadowed(machineId, new Set(message.threads.map((thread) => thread.threadId)))
        await machineThreads(machineId, async () => message.threads)
        return
      case 'snapshot-part': {
        // #2066: a large snapshot arrives as parts of one seq. Each part's threads are applied as it lands; the last part drops what no part carried and records the seq.
        if (message.part === 0) {
          if (message.reason === 'connect' && !held.stale && message.seq < held.lastSeq) {
            log(`agent link: snapshot seq ${message.seq} below held seq ${held.lastSeq} from machine ${machineId} ignored`)
            partials.set(machineId, { seq: message.seq, next: 1, ids: new Set(), ignored: true })
            return
          }
          partials.set(machineId, { seq: message.seq, next: 0, ids: new Set(), ignored: false })
        }
        const run = partials.get(machineId)
        if (run === undefined || run.seq !== message.seq || run.next !== message.part) {
          // A snapshot that lost a part cannot complete: the rest of its parts are dropped and the agent is asked for the whole snapshot again (`askForSnapshot` logs the one line).
          partials.delete(machineId)
          askForSnapshot(socket, machineId, `snapshot part ${message.part} of seq ${message.seq} out of order`)
          return
        }
        run.next = message.part + 1
        if (run.ignored) {
          if (message.part === message.parts - 1) partials.delete(machineId)
          return
        }
        for (const thread of message.threads) run.ids.add(thread.threadId)
        try {
          // The machine's seq and stale flag stay as held until the last part, so a link that drops midway leaves a snapshot that never completed marked as it was.
          await store.apply(machineId, { seq: held.lastSeq, threads: message.threads, removedThreadIds: [] })
          if (message.part === message.parts - 1) {
            await store.retain(machineId, { bootId: held.bootId, lastSeq: message.seq, stale: false }, run.ids)
            partials.delete(machineId)
            clearResync(machineId)
            await dropShadowed(machineId, run.ids)
          }
          await machineThreads(machineId, async () => message.threads)
        } catch (error) {
          // A store write that failed leaves a hole in the snapshot: drop the run and ask for the snapshot again.
          partials.delete(machineId)
          askForSnapshot(socket, machineId, `snapshot part ${message.part} of seq ${message.seq} not stored`)
          throw error
        }
        return
      }
      case 'changes':
        // Before this boot's snapshot there is nothing to apply a batch to: ask for a replay from the start.
        if (held.stale) {
          askForSnapshot(socket, machineId, `changes seq ${message.seq} before its snapshot`)
          return
        }
        // Batches apply in seq order: an old or repeated batch is dropped, and a skipped one asks the agent to replay from the last seq held.
        if (message.seq <= held.lastSeq) {
          log(`agent link: changes seq ${message.seq} from machine ${machineId} at or below held seq ${held.lastSeq} dropped`)
          return
        }
        if (message.seq > held.lastSeq + 1) {
          send(socket, { v: 1, kind: 'resume', afterSeq: held.lastSeq })
          return
        }
        if (options.onThreadChange !== undefined) {
          for (const thread of message.threads) {
            try {
              const held = (await store.findAll(thread.threadId)).find((t) => t.machineId === machineId)
              await options.onThreadChange(machineId, held, thread)
            } catch (error) {
              log(`agent link: inbound events of thread ${thread.threadId} not journaled: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
        }
        await store.apply(machineId, message)
        return
      case 'health':
        // docketship#5307: the agent sends one on connect and one on each change of whether its T3 answers; `t3Answers` reads the latest of the machine's live socket.
        if (session.machineId !== null && connections.get(session.machineId) === socket) {
          if (message.t3Reachable) t3Down.delete(session.machineId)
          else t3Down.add(session.machineId)
        }
        return
      case 'launch-progress': {
        const entry = pending.get(message.requestId)
        if (entry === undefined || entry.socket !== socket) return
        entry.rearm?.()
        entry.progress?.(message.step)
        return
      }
      case 'reply': {
        const entry = pending.get(message.requestId)
        const late = lateReplies.get(message.requestId)
        if (entry === undefined && late !== undefined && late.socket === socket) {
          // docketship#5006: the command timed out, and the agent answered anyway; a launch reply records the thread it started.
          lateReplies.delete(message.requestId)
          if (!message.ok) {
            log(`agent link: late error reply for ${late.command} ${message.requestId} dropped`)
            return
          }
          log(`agent link: late reply for ${late.command} ${message.requestId} reconciled`)
          await Promise.resolve(late.onLate(message.result)).catch((error: unknown) => log(`agent link: late reply for ${late.command} ${message.requestId} not recorded: ${error instanceof Error ? error.message : String(error)}`))
          return
        }
        if (entry === undefined || entry.socket !== socket) {
          log(`agent link: reply for unknown request ${message.requestId} dropped`)
          return
        }
        entry.cancelWait()
        pending.delete(message.requestId)
        if (message.ok) entry.resolve(message.result)
        else entry.reject(errorFor(message.error.code, message.error.message, message.error.outcome))
        return
      }
    }
  }

  function onConnection(socket: WebSocket): void {
    const session: { machineId: string | null } = { machineId: null }
    heardAt.set(socket, now())
    socket.on('pong', () => heardAt.set(socket, now()))
    // Messages of one socket apply one at a time, in arrival order, because the store is async.
    let queue: Promise<void> = Promise.resolve()
    // docketship#5532: a `samples` message (the machine's load, tokens and activity) has its own queue once the hello has named the machine. It reads nothing the other messages write, and a store write
    // that has not settled in the main queue would otherwise hold the load reading back, so the Fleet panel read `0 / 0 BUSY` with both agents connected. Samples of one part keep their order.
    // Each part has its own lane: a usage write that never settled after a restart (2026-12-22) held every load reading back, and the hub showed no machine.
    const samplesQueues = new Map<string, Promise<void>>()
    socket.on('message', (data) => {
      heardAt.set(socket, now())
      let raw: unknown
      try {
        raw = JSON.parse(data.toString())
      } catch {
        log('agent link: message that is not JSON dropped')
        return
      }
      const parsed = AgentToHubSchema.safeParse(raw)
      if (!parsed.success) {
        log(`agent link: invalid message dropped (${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')})`)
        return
      }
      const logFailure = (error: unknown): void => log(`agent link: ${error instanceof Error ? error.message : String(error)}`)
      if (parsed.data.kind === 'samples' && session.machineId !== null) {
        const message = parsed.data
        const part = samplePartsOf(message)
        const slowMs = options.slowSampleMs ?? SLOW_SAMPLE_MS
        const machineId = session.machineId
        const store = async (): Promise<void> => {
          const slow = setTimeout(() => log(`agent link: ${machineId}'s ${part} sample is still storing after ${Math.round(slowMs / 1000)} s; later ${part} samples wait for it`), slowMs)
          slow.unref()
          try {
            await onAgentMessage(socket, session, message)
          } finally {
            clearTimeout(slow)
          }
        }
        samplesQueues.set(part, (samplesQueues.get(part) ?? Promise.resolve()).then(store).catch(logFailure))
        return
      }
      queue = queue.then(() => onAgentMessage(socket, session, parsed.data)).catch(logFailure)
    })
    socket.on('close', () => {
      if (session.machineId !== null && connections.get(session.machineId) === socket) {
        const machineId = session.machineId
        connections.delete(machineId)
        changed()
        recordDisconnect(machineId)
      }
      for (const [requestId, late] of lateReplies) if (late.socket === socket) lateReplies.delete(requestId)
      failPending(socket, () => new AgentDisconnected())
    })
    socket.on('error', (error) => log(`agent link: socket error: ${error.message}`))
  }

  /** The one machine's copy of a thread; a Conflict naming the machines when two report the same id. */
  async function locate(threadId: string): Promise<HeldThread | undefined> {
    const found = await store.findAll(threadId)
    if (found.length > 1) throw new Conflict(`Thread ${threadId} is reported by machines ${found.map((t) => t.machineId).join(' and ')}`)
    return found[0]
  }

  /** The shared token passes with no record; a per-machine token passes with its record's id; a `write` named API token passes with its id (docketship#3); anything else is refused. */
  async function authenticate(header: string | undefined, token: string, namedTokens: NamedTokenLookup | undefined): Promise<{ tokenId?: string; apiTokenId?: string } | undefined> {
    if (hasToken(header, token)) return {}
    const bearer = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
    const record = await machineTokens.lookup(bearer)
    if (record !== undefined) return { tokenId: record.id }
    const named = bearer === '' ? undefined : await namedTokens?.(bearer)
    return named?.scope === 'write' ? { apiTokenId: named.id } : undefined
  }

  function onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, token: string, namedTokens: NamedTokenLookup | undefined): void {
    const url = new URL(req.url ?? '/', 'http://hub')
    const refuse = (status: string): void => {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      socket.destroy()
    }
    // #2111: the live-events socket.io server shares this HTTP server and answers its own path.
    if (url.pathname.startsWith(LIVE_EVENTS_PATH)) return
    if (url.pathname !== AGENT_LINK_PATH) {
      refuse('404 Not Found')
      return
    }
    // docketship#5214: a closed link takes no new agent. An agent reconnects 500 ms after the hub ends its link; a socket accepted after `close` would hold the stopping hub open.
    if (closed) {
      refuse('503 Service Unavailable')
      return
    }
    authenticate(req.headers.authorization, token, namedTokens).then(
      (accepted) => {
        if (socket.destroyed) return
        if (closed) {
          refuse('503 Service Unavailable')
          return
        }
        if (accepted === undefined) {
          log('agent link: connection without a valid token refused')
          refuse('401 Unauthorized')
          return
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          if (accepted.tokenId !== undefined) {
            const id = accepted.tokenId
            tokenOfSocket.set(ws, id)
            const sockets = socketsOfToken.get(id) ?? new Set<WebSocket>()
            sockets.add(ws)
            socketsOfToken.set(id, sockets)
            ws.once('close', () => {
              sockets.delete(ws)
              if (sockets.size === 0 && socketsOfToken.get(id) === sockets) socketsOfToken.delete(id)
            })
          }
          if (accepted.apiTokenId !== undefined) {
            const id = accepted.apiTokenId
            const sockets = socketsOfApiToken.get(id) ?? new Set<WebSocket>()
            sockets.add(ws)
            socketsOfApiToken.set(id, sockets)
            ws.once('close', () => {
              sockets.delete(ws)
              if (sockets.size === 0 && socketsOfApiToken.get(id) === sockets) socketsOfApiToken.delete(id)
            })
          }
          onConnection(ws)
        })
      },
      (error: unknown) => {
        log(`agent link: token check failed: ${error instanceof Error ? error.message : String(error)}`)
        if (!socket.destroyed) refuse('503 Service Unavailable')
      },
    )
  }

  /** Drops a machine, its threads and everything the link remembers about it. */
  async function dropMachine(machineId: string): Promise<void> {
    await store.forget(machineId)
    // The machine's reports go with its threads.
    t3Environments.delete(machineId)
    addresses.delete(machineId)
    cliPaths.delete(machineId)
    commandKinds.delete(machineId)
    clearResync(machineId)
    heldDigests.delete(machineId)
    savedDigests.delete(machineId)
    if (reports.delete(machineId)) {
      reportVersion += 1
      changed()
    }
  }

  /**
   * docketship#2744: a machine that reconnects under a new host name leaves the old name's copy of each thread in the store until `forgetAfterMs` ends. On Studio, Macbook under
   * `Macbook.local` and under a DHCP name held 5,336 threads twice: 8.4 MB of heap after a forced GC on a replica, and a 409 Conflict on every verb for those threads (`locate`).
   * When `machineId` has stored a complete snapshot (`ids`), every disconnected machine drops the threads `machineId` now reports, and is forgotten once none are left.
   * A connected machine's duplicate stays, and `locate` still answers it with the Conflict.
   */
  async function dropShadowedThreads(machineId: string, ids: ReadonlySet<string>): Promise<void> {
    for (const other of await store.machineIds()) {
      if (other === machineId || connections.has(other)) continue
      const meta = await store.meta(other)
      const held = await store.machine(other)
      if (meta === undefined || held === undefined) continue
      const keep = new Set(held.threads.map((thread) => thread.threadId).filter((id) => !ids.has(id)))
      if (keep.size === held.threads.length) continue
      if (keep.size === 0) {
        await dropMachine(other)
        log(`agent link: machine ${other} dropped: machine ${machineId} reports every thread it held`)
        continue
      }
      // `retain` marks the machine connected; the disconnect it had stays recorded.
      await store.retain(other, { bootId: held.bootId, lastSeq: held.lastSeq, stale: held.stale }, keep)
      await store.setDisconnected(other, meta.disconnectedAt)
      log(`agent link: machine ${other} dropped ${held.threads.length - keep.size} threads that machine ${machineId} reports`)
    }
  }

  /** `dropShadowedThreads` after a snapshot that is already stored: a throw is logged and never fails the snapshot. */
  async function dropShadowed(machineId: string, ids: ReadonlySet<string>): Promise<void> {
    try {
      await dropShadowedThreads(machineId, ids)
    } catch (error) {
      log(`agent link: dropping the threads machine ${machineId} shadows failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function sweep(): Promise<void> {
    const at = now()
    for (const machineId of await store.machineIds()) {
      if (connections.has(machineId)) continue
      const since = (await store.meta(machineId))?.disconnectedAt ?? null
      if (since === null) await store.setDisconnected(machineId, at)
      else if (at - since >= forgetAfterMs) {
        await dropMachine(machineId)
        log(`agent link: threads of machine ${machineId} dropped after ${forgetAfterMs} ms without a connection`)
      }
    }
  }

  /** Sends one command built from a requestId (a fresh one unless the caller passes its own) and resolves with the agent's reply result, within `timeoutMs`. With `restartOnProgress`, each `launch-progress` message restarts that wait (docketship#4343). */
  function sendCommand(socket: WebSocket, machineId: string, build: (requestId: string) => HubToAgentMessage, timeoutMs: number = options.timeoutMs, progress?: Pending['progress'], restartOnProgress = false, requestId: string = options.newId(), onLate?: LateReply['onLate']): Promise<ReplyResult> {
    return new Promise<ReplyResult>((resolve, reject) => {
      // The command's `kind` is known once `build` has run; the timer reads it when it fires.
      let command = 'unknown'
      const startTimer = (): (() => void) => commandClock.setTimeout(() => {
        pending.delete(requestId)
        if (onLate !== undefined) {
          for (const [id, late] of lateReplies) if (late.until <= now()) lateReplies.delete(id)
          lateReplies.set(requestId, { socket, command, until: now() + LATE_REPLY_TTL_MS, onLate })
        }
        reject(new AgentCommandTimeout(machineId, command, timeoutMs))
      }, timeoutMs)
      const entry: Pending = { socket, resolve, reject, cancelWait: startTimer(), progress }
      if (restartOnProgress) {
        entry.rearm = () => {
          entry.cancelWait()
          entry.cancelWait = startTimer()
        }
      }
      pending.set(requestId, entry)
      const failSend = (): void => {
        entry.cancelWait()
        pending.delete(requestId)
        reject(new AgentCommandUnavailable(`The command could not be sent to machine ${machineId}`, machineId, command))
      }
      try {
        const message = build(requestId)
        command = message.kind
        socket.send(JSON.stringify(message), (error) => {
          if (error instanceof Error) failSend()
        })
      } catch {
        failSend()
      }
    })
  }

  return {
    attach(server, token, namedTokens) {
      server.on('upgrade', (req, socket, head) => onUpgrade(req, socket, head, token, namedTokens))
      if (stopHeartbeat === undefined) {
        const timer = setInterval(beat, heartbeat.intervalMs)
        timer.unref()
        stopHeartbeat = () => clearInterval(timer)
      }
      stopSweep ??= (options.startLoop ?? createLoopStarter())(() => sweep().catch((error: unknown) => log(`agent link: sweep failed: ${error instanceof Error ? error.message : String(error)}`)), SWEEP_EVERY_MS)
    },
    mintMachineToken: () => machineTokens.mint(),
    revokeApiToken(id) {
      const sockets = [...(socketsOfApiToken.get(id) ?? [])]
      for (const socket of sockets) socket.terminate()
      if (sockets.length > 0) log(`agent link: API token ${id.slice(0, 8)} revoked: ${sockets.length} socket(s) ended`)
      return sockets.length
    },
    async acceptsMachineToken(presented) {
      return (await machineTokens.lookup(presented)) !== undefined
    },
    async machineStatus(machineId) {
      return { connected: connections.get(machineId)?.readyState === WebSocket.OPEN, tokens: await machineTokens.count(machineId) }
    },
    async lastSeenAgeS(machineId) {
      const at = lastSeen.get(machineId) ?? (await store.meta(machineId))?.disconnectedAt ?? null
      return at === null ? null : Math.max(0, Math.floor((now() - at) / 1000))
    },
    async revokeMachine(machineId) {
      const ids = await machineTokens.revoke(machineId)
      const sockets = new Set<WebSocket>()
      const connected = connections.get(machineId)
      if (connected !== undefined) sockets.add(connected)
      for (const id of ids) for (const socket of socketsOfToken.get(id) ?? []) sockets.add(socket)
      for (const socket of sockets) socket.terminate()
      log(`agent link: machine ${machineId} revoked: ${ids.length} token(s) deleted, ${sockets.size} socket(s) ended`)
      return { tokens: ids.length, disconnected: sockets.size > 0 }
    },
    close() {
      closed = true
      stopReload?.()
      stopReload = undefined
      stopSweep?.()
      stopSweep = undefined
      stopHeartbeat?.()
      stopHeartbeat = undefined
      for (const machineId of [...resyncTimers.keys()]) clearResync(machineId)
      // docketship#5006: the disconnects are written now, while the store is open; the sockets' `close` events come after it may have closed.
      for (const machineId of [...connections.keys()]) {
        connections.delete(machineId)
        recordDisconnect(machineId)
      }
      lateReplies.clear()
      for (const client of wss.clients) client.terminate()
    },
    async settled() {
      while (disconnectWrites.size > 0) await Promise.allSettled([...disconnectWrites])
    },
    sweep,
    reported: () => [...reports.values()],
    reportedVersion: () => reportVersion,
    t3EnvironmentIds: () => Object.fromEntries(t3Environments),
    tailnetAddresses: () => Object.fromEntries(addresses),
    cliPathOf: (machineId) => cliPaths.get(machineId),
    machineForAddress(address) {
      for (const [machineId, list] of addresses) {
        const socket = connections.get(machineId)
        if (list.includes(address) && socket !== undefined && socket.readyState === WebSocket.OPEN) return machineId
      }
      return undefined
    },
    async openFrom(threadId, viewerAddress) {
      const thread = await locate(threadId)
      if (thread === undefined) throw new NotFound(`No thread ${threadId}`)
      const viewer = viewerAddress === undefined ? undefined : this.machineForAddress(viewerAddress)
      const socket = viewer === undefined || viewer === thread.machineId ? undefined : connections.get(viewer)
      if (viewer === undefined || socket === undefined) {
        if (viewerAddress !== undefined && viewer === undefined && !fallbackLogged.has(viewerAddress)) {
          fallbackLogged.add(viewerAddress)
          log(`agent link: no connected agent reports ${viewerAddress}; open of ${threadId} runs on machine ${thread.machineId}`)
        }
        return this.command(threadId, 'open')
      }
      const environmentId = t3Environments.get(thread.machineId)
      return sendCommand(socket, viewer, (requestId) => ({ v: 1, kind: 'open', requestId, threadId, ...(environmentId === undefined ? {} : { environmentId }) }))
    },
    serves: (machineId, kind) => commandKinds.get(machineId)?.has(kind) === true,
    machineOfEnvironment: (environmentId) => [...t3Environments].find(([, id]) => id === environmentId)?.[0],
    async launchOn(machineId, payload, onProgress, requestId, onLate) {
      const socket = connections.get(machineId)
      if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw agentNotConnected(machineId, 'launch')
      return sendCommand(socket, machineId, (id) => ({ v: 1, kind: 'launch', requestId: id, ...payload }), options.launchTimeoutMs ?? LAUNCH_COMMAND_TIMEOUT_MS, onProgress, true, requestId, onLate)
    },
    async checkOn(machineId, payload, timeoutMs = CHECK_COMMAND_TIMEOUT_MS) {
      const socket = connections.get(machineId)
      if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw agentNotConnected(machineId, 'check')
      return sendCommand(socket, machineId, (requestId) => ({ v: 1, kind: 'check', requestId, check: payload.check, repo: payload.repo, pr: payload.pr, sha: payload.sha, ...(payload.project === undefined ? {} : { project: payload.project }), ...(payload.story === undefined ? {} : { story: payload.story }) }), timeoutMs)
    },
    async checkAbortOn(machineId, payload, timeoutMs = CHECK_ABORT_TIMEOUT_MS) {
      const socket = connections.get(machineId)
      if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw agentNotConnected(machineId, 'check-abort')
      return sendCommand(socket, machineId, (requestId) => ({ v: 1, kind: 'check-abort', requestId, repo: payload.repo, pr: payload.pr, sha: payload.sha }), timeoutMs)
    },
    async machineOn(machineId, payload, timeoutMs = MACHINE_COMMAND_TIMEOUT_MS) {
      const socket = connections.get(machineId)
      if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw agentNotConnected(machineId, 'machine')
      return sendCommand(socket, machineId, (requestId) => ({ v: 1, kind: 'machine', requestId, op: payload.op, ...(payload.body === undefined ? {} : { body: payload.body }) }), timeoutMs)
    },
    async worktreeClearOn(machineId, payload) {
      const socket = connections.get(machineId)
      if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw agentNotConnected(machineId, 'worktree-clear')
      return sendCommand(socket, machineId, (requestId) => ({ v: 1, kind: 'worktree-clear', requestId, repo: payload.repo, id: payload.id, title: payload.title, ...(payload.ladderId === undefined ? {} : { ladderId: payload.ladderId }) }), options.timeoutMs)
    },
    async journeyRunOn(machineId, payload, timeoutMs = JOURNEY_COMMAND_TIMEOUT_MS) {
      const socket = connections.get(machineId)
      if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw new Unavailable(`The agent of machine ${machineId} is not connected`)
      return sendCommand(socket, machineId, (requestId) => ({ v: 1, kind: 'journey-run', requestId, ref: payload.ref, sha: payload.sha }), timeoutMs)
    },
    async worktreeDirtyOn(machineId, payload) {
      const socket = connections.get(machineId)
      if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw new Unavailable(`The agent of machine ${machineId} is not connected`)
      return sendCommand(socket, machineId, (requestId) => ({ v: 1, kind: 'worktree-dirty', requestId, repo: payload.repo, branch: payload.branch }), options.timeoutMs)
    },
    async worktreesDirtyOn(machineId, payload) {
      const socket = connections.get(machineId)
      if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw new Unavailable(`The agent of machine ${machineId} is not connected`)
      return sendCommand(socket, machineId, (requestId) => ({ v: 1, kind: 'worktrees-dirty', requestId, repo: payload.repo, branches: payload.branches }), options.timeoutMs)
    },
    async verifyOn(machineId, payload, timeoutMs) {
      const socket = connections.get(machineId)
      if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw new Unavailable(`The agent of machine ${machineId} is not connected`)
      return sendCommand(socket, machineId, (requestId) => ({ v: 1, kind: 'verify', requestId, repo: payload.repo, branch: payload.branch, cmd: payload.cmd, timeoutMs: payload.timeoutMs, ...(payload.previousSha === undefined ? {} : { previousSha: payload.previousSha }) }), timeoutMs ?? payload.timeoutMs + VERIFY_REPLY_MARGIN_MS)
    },
    ready: () => loaded,
    connected: () => [...connections].filter(([, socket]) => socket.readyState === WebSocket.OPEN).map(([machineId]) => machineId),
    t3Answers(machineId) {
      const live = [...connections].filter(([, socket]) => socket.readyState === WebSocket.OPEN).map(([id]) => id)
      if (machineId !== undefined && live.includes(machineId)) return !t3Down.has(machineId)
      return live.some((id) => !t3Down.has(id))
    },
    list: async () => {
      const threads = await store.all()
      const answering = options.answering
      const answered = answering === undefined ? threads : threads.map((thread) => (thread.openUserInput !== null && answering.has(thread.threadId) ? { ...thread, openUserInput: null } : thread))
      const parked = options.parked
      return parked === undefined ? answered : answered.map((thread) => parked.overlay(thread))
    },
    version: () => store.version() + (options.answering?.version() ?? 0) + (options.parked?.version() ?? 0),
    get: (threadId) => locate(threadId),
    async message(threadId, input) {
      const thread = await locate(threadId)
      if (thread === undefined) throw new NotFound(`No thread ${threadId}`)
      const socket = connections.get(thread.machineId)
      if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw agentNotConnected(thread.machineId, 'message')
      await sendCommand(socket, thread.machineId, (requestId) => ({ v: 1, kind: 'message', requestId, threadId, text: input.text, commandId: input.commandId, messageId: input.messageId, ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }) }))
    },
    async receipt(threadId, messageId) {
      const thread = await locate(threadId)
      if (thread === undefined) throw new NotFound(`No thread ${threadId}`)
      const socket = connections.get(thread.machineId)
      if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw agentNotConnected(thread.machineId, 'receipt')
      if (!commandKinds.get(thread.machineId)?.has('receipt')) throw new Unavailable(`The agent of machine ${thread.machineId} does not serve receipt`)
      const result = await sendCommand(socket, thread.machineId, (requestId) => ({ v: 1, kind: 'receipt', requestId, threadId, messageId }))
      return result.receipt ?? null
    },
    async digest(threadId) {
      const thread = await locate(threadId)
      if (thread === undefined) throw new NotFound(`No thread ${threadId}`)
      const socket = connections.get(thread.machineId)
      if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw agentNotConnected(thread.machineId, 'digest')
      if (!commandKinds.get(thread.machineId)?.has('digest')) throw new Unavailable(`The agent of machine ${thread.machineId} does not serve digest`)
      const result = await sendCommand(socket, thread.machineId, (requestId) => ({ v: 1, kind: 'digest', requestId, threadId }))
      return result.digest ?? ''
    },
    async command(threadId, requested, text, modelSelection, candidates, pr, rule) {
      const thread = await locate(threadId)
      if (thread === undefined) throw new NotFound(`No thread ${threadId}`)
      // docketship#2685: a message to a thread that holds an open question queues behind it. An agent that serves `answer` responds to the question instead; an older one gets the message.
      const verb: ThreadVerb = requested === 'message' && thread.openUserInput !== null && commandKinds.get(thread.machineId)?.has('answer') === true ? 'answer' : requested
      if ((verb === 'message' || verb === 'answer') && text === undefined) throw new BadRequest('message needs text')
      const socket = connections.get(thread.machineId)
      if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw agentNotConnected(thread.machineId, verb)
      // The read is the hub's own mirror and never blocks a settle: a throw reads as unknown.
      const parked = verb === 'settle' ? await options.parkedFor?.(threadId).catch(() => undefined) : undefined
      const launched = verb === 'settle' ? await options.launchedFor?.(threadId).catch(() => undefined) : undefined
      return sendCommand(socket, thread.machineId, (requestId) => messageFor(verb, requestId, threadId, text, parked, launched, modelSelection, candidates, pr, rule))
    },
  }
}

/** docketship#2256: the ids and text of one message the hub sends; a resend of one record passes the same ids so T3 dedupes it. */
export interface MessageInput {
  text: string
  commandId: string
  messageId: string
  modelSelection?: ModelSelection | undefined
}

/**
 * docketship#2256: the threads the hand guard must treat as holding a pending runtime request. A thread is left out only when its machine's agent names `pending-requests` in its hello, the
 * agent's connection is current (the machine's thread list is not stale), and the thread's `pendingRequest` flag is false. Every other thread is in the set: an agent that predates the report,
 * a read the agent could not make and a stale list all read as "a request may be pending", so the guard fails closed.
 */
export async function pendingRequestThreads(link: Pick<AgentLink, 'list' | 'serves'>): Promise<ReadonlySet<string>> {
  const held = new Set<string>()
  for (const thread of await link.list()) {
    if (thread.stale || !link.serves(thread.machineId, 'pending-requests') || thread.pendingRequest !== false) held.add(thread.threadId)
  }
  return held
}

/**
 * docketship#2253: whether a scheduled task is bound to each thread the agents hold, as the message class reads it (`scheduledTasks` on the link's thread). A thread whose agent could not read T3's task list reads as null:
 * unknown, which the settle guard treats as held.
 */
export async function scheduledTaskThreads(link: Pick<AgentLink, 'list'>): Promise<ReadonlyMap<string, boolean | null>> {
  return new Map((await link.list()).map((thread) => [thread.threadId, thread.scheduledTasks === undefined ? null : thread.scheduledTasks.length > 0]))
}
