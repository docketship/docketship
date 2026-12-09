import { HubToAgentSchema, type AgentLinkThread, type AgentToHubMessage, type ERROR_CODES } from '@docketship/contracts'
import { hashOf } from '../../../src/core/hash.js'
import { CommandError, type CommandResult, type T3Commands } from './commands.js'
import type { ThreadRead, ThreadReader } from './reader.js'
import type { AgentSamplers } from './samplers.js'

type ErrorCode = (typeof ERROR_CODES)[number]
type ChangesMessage = Extract<AgentToHubMessage, { kind: 'changes' }>
type RegistryMessage = Extract<AgentToHubMessage, { kind: 'registry' }>
/** The ledger fields of a `registry` message: this machine's picker.db as `readLedger` reads it. */
export type LedgerReport = Omit<RegistryMessage, 'v' | 'kind' | 'registry'>

export interface AgentSocket {
  send(data: string): void
  close(): void
}
export interface SocketHandlers {
  onOpen(): void
  onMessage(data: string): void
  onClose(): void
}
export type SocketFactory = (url: string, handlers: SocketHandlers) => AgentSocket
export interface Timers {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>
  clearTimeout(handle: ReturnType<typeof setTimeout>): void
}

export interface AgentOptions {
  hubUrl: string
  machineId: string
  agentVersion: string
  t3EnvironmentId: string | null
  /** #2687: this machine's tailnet IPv4 addresses, sent in hello. Absent or empty: none are sent. */
  tailnetAddresses?: () => readonly string[]
  /** docketship#3686: the `cli.js` this agent runs from, sent in hello. Absent or returning undefined: none is sent, and the hub keeps naming its own. */
  cliPath?: () => string | undefined
  /** New per agent process. */
  bootId: string
  reader: ThreadReader
  /** Where the agent reports an exception it caught; one line per call. */
  log: (message: string) => void
  commands: T3Commands
  createSocket: SocketFactory
  timers: Timers
  /** How many `changes` batches a `resume` can replay. Default 100. */
  bufferSize?: number
  /** The most bytes the replayable batches' ids and digests hold in all; the oldest batch goes first. Default 8 MB. */
  bufferBytes?: number
  /**
   * #2066: starts watching T3's database; the agent reads once per `onChange` signal (the reader's delta read). Returns the stop function, or undefined
   * when no watcher could start, which leaves the slow poll as the only trigger. Absent: no watcher.
   */
  watch?: (onChange: () => void, onError: () => void) => (() => void) | undefined
  /** #2066: milliseconds between timed reads while a watcher that failed after start is re-armed. Applies only when `pollIntervalMs` is above 0. Default 5000. */
  degradedPollMs?: number
  /** #2066: first and largest delay between attempts to re-arm a failed watcher; the delay doubles per failed attempt. Defaults 500 and 30000. */
  watchRearm?: { baseMs: number; maxMs: number }
  /** Milliseconds between timed reads: the fallback poll when no watcher runs, and the tick that gives the reader its full read every 60 s. 0 leaves reads to `poll()` and the watcher. Default 60000. */
  pollIntervalMs?: number
  /** First and largest reconnect delay; the delay doubles per failed attempt. Defaults 500 and 30000. */
  reconnect?: { baseMs: number; maxMs: number }
  /** #2072: this machine's registry GitHub repos. Sent in `hello` and in each `registry` message; one that throws is logged and left out. */
  registry?: () => readonly string[]
  /** #2072: this machine's picker.db ledger, read-only. Undefined (a file that cannot be read) leaves the ledger fields out of the message. */
  ledger?: () => LedgerReport | undefined
  /** Milliseconds between `registry` messages; 0 leaves them to `sync()` and the connect. Default 300000 (5 minutes). */
  syncIntervalMs?: number
  /** #2364: this machine's activity, token and host-resource samplers. Each sample goes to the hub as a `samples` message, and only after a welcome that lists `samples`. Absent: no samples. */
  samplers?: AgentSamplers
  /** #2364: milliseconds between each sampler's samples; 0 leaves that sampler to `sampleNow()` and the welcome. Defaults: activity 60000, tokens 300000, resources 10000. */
  sampleIntervalsMs?: { activity?: number; tokens?: number; resources?: number; accounts?: number; openrouter?: number; antigravity?: number; threadUsage?: number }
}

export interface Agent {
  start(): void
  stop(): void
  /** Reads T3 once and sends `changes` when a thread differs from the last one sent. Does nothing while disconnected. */
  poll(): Promise<void>
  /** Sends one `registry` message with a fresh read of the registry and the ledger. Does nothing while disconnected or with neither source configured. */
  sync(): Promise<void>
  /** #2364: takes one sample of each configured sampler and sends the ones that report. Does nothing while disconnected or before the hub's welcome lists `samples`. */
  sampleNow(): Promise<void>
}

type SampleKind = 'activity' | 'tokens' | 'resources' | 'accounts' | 'openrouter' | 'antigravity' | 'threadUsage'
const SAMPLE_KINDS: readonly SampleKind[] = ['activity', 'tokens', 'resources', 'accounts', 'openrouter', 'antigravity', 'threadUsage']
/** docketship#5026: the most samples one `threadUsage` pass sends; a first read of 15 days of turns is about 7 of them. */
const THREAD_USAGE_MAX_PASSES = 20
const DEFAULT_SAMPLE_MS: Readonly<Record<SampleKind, number>> = { activity: 60_000, tokens: 300_000, resources: 10_000, accounts: 300_000, openrouter: 300_000, antigravity: 300_000, threadUsage: 300_000 }

const REPLY_MEMORY = 200
/** #2066: a snapshot of more threads than this goes as `snapshot-part` messages of this many threads, so no frame holds the whole window (3,000 threads are 30 MB). */
const SNAPSHOT_PART_THREADS = 100
const DEFAULT_BUFFER_BYTES = 8 * 1024 * 1024

/** What a `resume` replays for one batch: the thread ids and digests it carried, not the threads. A replayed batch takes each thread's version from the agent's current state. */
interface BufferedBatch {
  seq: number
  ids: string[]
  digests: string[]
  removedThreadIds: string[]
  /** Estimated bytes the arrays hold, two per character. */
  bytes: number
}

const bytesOf = (strings: readonly string[]): number => strings.reduce((sum, s) => sum + 2 * s.length + 16, 0)

/** #2066: the reader hands back the same object for an unchanged thread, so a poll digests only the objects it has not seen. */
const digestCache = new WeakMap<AgentLinkThread, string>()
const digestOf = (thread: AgentLinkThread): string => {
  const known = digestCache.get(thread)
  if (known !== undefined) return known
  const digest = hashOf(JSON.stringify(thread))
  digestCache.set(thread, digest)
  return digest
}

/** The requestId of a message that failed the schema, when it has a usable one. */
function requestIdOf(raw: unknown): string {
  if (typeof raw === 'object' && raw !== null && 'requestId' in raw && typeof raw.requestId === 'string' && raw.requestId !== '') return raw.requestId
  return 'unknown'
}

export function createAgent(options: AgentOptions): Agent {
  const bufferSize = options.bufferSize ?? 100
  const bufferBytes = options.bufferBytes ?? DEFAULT_BUFFER_BYTES
  const pollMs = options.pollIntervalMs ?? 60_000
  const syncMs = options.syncIntervalMs ?? 300_000
  const degradedMs = options.degradedPollMs ?? 5000
  const rearmBackoff = options.watchRearm ?? { baseMs: 500, maxMs: 30_000 }
  const backoff = options.reconnect ?? { baseMs: 500, maxMs: 30_000 }
  const { timers } = options

  let socket: AgentSocket | null = null
  let connected = false
  let stopped = false
  let attempt = 0
  let seq = 0
  let t3Ok = true
  let snapshotSent = false
  const replies = new Map<string, Promise<AgentToHubMessage>>()
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let syncTimer: ReturnType<typeof setTimeout> | undefined
  const sampleTimers = new Map<SampleKind, ReturnType<typeof setTimeout>>()
  const sampling = new Set<SampleKind>()
  /** The sampler kinds whose last run failed, so a failure that repeats every 10 s is logged once. */
  const sampleFailing = new Set<SampleKind>()
  const buffer: BufferedBatch[] = []
  let bufferHeld = 0
  const digests = new Map<string, string>()
  const held = new Map<string, AgentLinkThread>()
  let queue: Promise<void> = Promise.resolve()
  let stopWatch: (() => void) | undefined
  let signalQueued = false
  let degraded = false
  let currentArm: object | undefined
  let rearmAttempt = 0
  let rearmTimer: ReturnType<typeof setTimeout> | undefined

  const enqueue = (work: () => Promise<void>): Promise<void> => {
    queue = queue.then(work).catch((error: unknown) => {
      reportFailure(error)
    })
    return queue
  }
  /** The optional messages the connected hub said it accepts (`welcome`); empty until it says. */
  let hubAccepts = new Set<string>()
  /** docketship#3345: the salt of the connected hub's welcome; undefined until it says, or when the hub sends none. */
  let hubSalt: string | undefined

  const send = (message: AgentToHubMessage): void => {
    if (connected) socket?.send(JSON.stringify(message))
  }
  type Outcome = ({ ok: true } & CommandResult) | { ok: false; code: ErrorCode; message: string; outcome?: 'rejected' | 'unreachable' | 'unknown' | undefined }
  const replyOf = (requestId: string, outcome: Outcome): AgentToHubMessage =>
    outcome.ok
      ? { v: 1, kind: 'reply', requestId, ok: true, result: { ...(outcome.threadId === undefined ? {} : { threadId: outcome.threadId }), ...(outcome.launch === undefined ? {} : { launch: outcome.launch }), ...(outcome.dismiss === undefined ? {} : { dismiss: outcome.dismiss }), ...(outcome.check === undefined ? {} : { check: outcome.check }), ...(outcome.notes === undefined ? {} : { notes: outcome.notes }), ...(outcome.machine === undefined ? {} : { machine: outcome.machine }), ...(outcome.journey === undefined ? {} : { journey: outcome.journey }), ...(outcome.archived === undefined ? {} : { archived: outcome.archived }), ...(outcome.worktreeClear === undefined ? {} : { worktreeClear: outcome.worktreeClear }), ...(outcome.worktreeDirty === undefined ? {} : { worktreeDirty: outcome.worktreeDirty }), ...(outcome.dirtyBranches === undefined ? {} : { dirtyBranches: outcome.dirtyBranches }), ...(outcome.receipt === undefined ? {} : { receipt: outcome.receipt }), ...(outcome.digest === undefined ? {} : { digest: outcome.digest }), ...(outcome.verify === undefined ? {} : { verify: outcome.verify }) } }
      : { v: 1, kind: 'reply', requestId, ok: false, error: { code: outcome.code, message: outcome.message, ...(outcome.outcome === undefined ? {} : { outcome: outcome.outcome }) } }
  const reply = (requestId: string, outcome: Outcome): void => send(replyOf(requestId, outcome))

  /**
   * The threads the hub's rows need. The reader hands over exactly the set the bridge's T3 read keeps (`createT3Source`: the 14-day window, every `dk.` thread,
   * every old open thread for the hand-settle pass, and the threads that are running, asking, or hold a subagent or tool), so the agent applies no filter
   * and no window of its own. A deleted thread is reported with `deletedAt` set (the bridge's rows keep it, and a launch whose thread T3 deleted must find it, #2090).
   * A held thread that drops out of a successful read is reported once as removed.
   */
  const reportable = (threads: readonly AgentLinkThread[]): AgentLinkThread[] => [...threads]
  const clearBuffer = (): void => {
    buffer.length = 0
    bufferHeld = 0
  }
  const remember = (threads: readonly AgentLinkThread[]): void => {
    digests.clear()
    held.clear()
    for (const t of reportable(threads)) {
      digests.set(t.threadId, digestOf(t))
      held.set(t.threadId, t)
    }
  }
  /** Sends the held threads as one `snapshot`, or as `snapshot-part` messages of one seq when there are more than `SNAPSHOT_PART_THREADS`. */
  const sendSnapshot = (reason: 'connect' | 'resume-gap'): void => {
    const threads = [...held.values()]
    if (threads.length <= SNAPSHOT_PART_THREADS) {
      send({ v: 1, kind: 'snapshot', seq, reason, threads })
      return
    }
    const parts = Math.ceil(threads.length / SNAPSHOT_PART_THREADS)
    for (let part = 0; part < parts; part += 1) send({ v: 1, kind: 'snapshot-part', seq, reason, part, parts, threads: threads.slice(part * SNAPSHOT_PART_THREADS, (part + 1) * SNAPSHOT_PART_THREADS) })
  }
  const setHealth = (problem: string | null, force = false): void => {
    const ok = problem === null
    if (ok === t3Ok && !force) return
    t3Ok = ok
    send({ v: 1, kind: 'health', ok, t3Reachable: ok, ...(ok ? {} : { detail: problem }) })
  }
  function reportFailure(error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error)
    options.log(`agent: ${error instanceof Error ? (error.stack ?? detail) : detail}`)
    try {
      setHealth(detail)
    } catch (sendError) {
      options.log(`agent: health not sent: ${String(sendError)}`)
    }
  }
  async function readT3(): Promise<ThreadRead> {
    try {
      return await options.reader.read()
    } catch (error) {
      reportFailure(error)
      return { threads: [], problem: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Sends a snapshot of a fresh read; with a read problem it sends health ok:false and no snapshot. */
  async function connectSnapshot(force: boolean): Promise<void> {
    const read = await readT3()
    if (force || read.problem === null) setHealth(read.problem, force)
    if (read.problem !== null) return
    seq += 1
    clearBuffer()
    remember(read.threads)
    snapshotSent = true
    sendSnapshot('connect')
  }

  async function pollNow(): Promise<void> {
    if (!connected) return
    if (!snapshotSent) return connectSnapshot(false)
    const read = await readT3()
    setHealth(read.problem)
    if (read.problem !== null) return
    // A held thread the read no longer returns (out of the window and idle) is removed once; it leaves `digests` with the batch.
    const wanted = reportable(read.threads)
    const wantedIds = new Set(wanted.map((t) => t.threadId))
    const changedDigests: string[] = []
    const changed = wanted.filter((t) => {
      const digest = digestOf(t)
      if (digests.get(t.threadId) !== digest) {
        changedDigests.push(digest)
        return true
      }
      // #2793: an unchanged thread takes the reader's newest object (same digest, same content). The reader keeps its newest read, so keeping
      // the older object held a second copy of every thread after each full read (17 MB of a replica's 77 MB heap).
      held.set(t.threadId, t)
      return false
    })
    const removedThreadIds = [...digests.keys()].filter((id) => !wantedIds.has(id))
    if (changed.length === 0 && removedThreadIds.length === 0) return
    seq += 1
    const message: ChangesMessage = { v: 1, kind: 'changes', seq, threads: changed, removedThreadIds }
    const batch: BufferedBatch = { seq, ids: changed.map((t) => t.threadId), digests: changedDigests, removedThreadIds, bytes: 0 }
    batch.bytes = bytesOf(batch.ids) + bytesOf(batch.digests) + bytesOf(removedThreadIds)
    buffer.push(batch)
    bufferHeld += batch.bytes
    while (buffer.length > bufferSize || bufferHeld > bufferBytes) {
      const dropped = buffer.shift()
      if (dropped === undefined) break
      bufferHeld -= dropped.bytes
    }
    changed.forEach((t, i) => {
      digests.set(t.threadId, changedDigests[i] ?? digestOf(t))
      held.set(t.threadId, t)
    })
    for (const id of removedThreadIds) {
      digests.delete(id)
      held.delete(id)
    }
    send(message)
  }

  /** A batch for a replay: each id's current thread, and as removed every id the agent no longer holds. */
  function rebuild(batch: BufferedBatch): ChangesMessage {
    const threads: AgentLinkThread[] = []
    const removedThreadIds = [...batch.removedThreadIds]
    for (const id of batch.ids) {
      const current = held.get(id)
      if (current === undefined) removedThreadIds.push(id)
      else threads.push(current)
    }
    return { v: 1, kind: 'changes', seq: batch.seq, threads, removedThreadIds }
  }

  /** A local source's read, or undefined when it throws (logged). */
  function readLocal<T>(what: string, read: () => T): T | undefined {
    try {
      return read()
    } catch (error) {
      options.log(`agent: ${what} not read: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  /** The hello's `tailnetAddresses` field; a reader that throws is logged and leaves the field out. */
  function tailnetField(): { tailnetAddresses?: string[] } {
    const read = options.tailnetAddresses
    if (read === undefined) return {}
    const found = readLocal('tailnet addresses', read)
    return found === undefined || found.length === 0 ? {} : { tailnetAddresses: [...found] }
  }

  /** The hello's `cliPath` field; a reader that throws is logged and leaves the field out. */
  function cliPathField(): { cliPath?: string } {
    const read = options.cliPath
    if (read === undefined) return {}
    const found = readLocal('cli path', () => read())
    return found === undefined ? {} : { cliPath: found }
  }

  async function syncNow(): Promise<void> {
    if (!connected || (options.registry === undefined && options.ledger === undefined)) return
    const registry = options.registry === undefined ? undefined : readLocal('registry', options.registry)
    const ledger = options.ledger === undefined ? undefined : readLocal('ledger', options.ledger)
    send({ v: 1, kind: 'registry', ...(registry === undefined ? {} : { registry: [...registry] }), ...ledger })
  }

  /** One sampler's sample as a `samples` message, or nothing when the sampler has none. A sampler that throws is logged once per streak. */
  async function sampleKind(kind: SampleKind): Promise<void> {
    const samplers = options.samplers
    if (samplers === undefined || !connected || !hubAccepts.has('samples') || sampling.has(kind)) return
    sampling.add(kind)
    try {
      if (kind === 'activity' && samplers.activity !== undefined) {
        const activity = await samplers.activity()
        if (activity !== undefined) send({ v: 1, kind: 'samples', activity })
      } else if (kind === 'tokens' && samplers.tokens !== undefined) {
        const tokens = await samplers.tokens(hubSalt)
        if (tokens !== undefined) send({ v: 1, kind: 'samples', tokens })
      } else if (kind === 'resources' && samplers.resources !== undefined) {
        send({ v: 1, kind: 'samples', resources: await samplers.resources() })
      } else if (kind === 'accounts' && samplers.accounts !== undefined) {
        const accounts = await samplers.accounts(hubSalt)
        if (accounts !== undefined) send({ v: 1, kind: 'samples', accounts })
      } else if (kind === 'openrouter' && samplers.openrouter !== undefined) {
        const openrouter = await samplers.openrouter(hubSalt)
        if (openrouter !== undefined) send({ v: 1, kind: 'samples', openrouter })
      } else if (kind === 'antigravity' && samplers.antigravity !== undefined) {
        const antigravity = await samplers.antigravity(hubSalt)
        if (antigravity !== undefined) send({ v: 1, kind: 'samples', antigravity })
      } else if (kind === 'threadUsage' && samplers.threadUsage !== undefined) {
        // A full sample leaves turns waiting, so the pass goes on at once (a backfill) up to a cap; the next pass is the interval away.
        for (let pass = 0; pass < THREAD_USAGE_MAX_PASSES; pass++) {
          const read = await samplers.threadUsage()
          if (read === undefined) break
          send({ v: 1, kind: 'samples', threadUsage: read.sample })
          if (!read.more) break
        }
      }
      sampleFailing.delete(kind)
    } catch (error) {
      if (!sampleFailing.has(kind)) options.log(`agent: ${kind} sample not read: ${error instanceof Error ? error.message : String(error)}`)
      sampleFailing.add(kind)
    } finally {
      sampling.delete(kind)
    }
  }

  async function sampleNow(): Promise<void> {
    await Promise.all(SAMPLE_KINDS.map(sampleKind))
  }

  function scheduleSample(kind: SampleKind): void {
    const ms = options.sampleIntervalsMs?.[kind] ?? DEFAULT_SAMPLE_MS[kind]
    if (ms <= 0 || stopped || options.samplers === undefined) return
    sampleTimers.set(
      kind,
      timers.setTimeout(() => {
        void sampleKind(kind).then(() => scheduleSample(kind))
      }, ms),
    )
  }

  async function resume(afterSeq: number): Promise<void> {
    if (afterSeq === seq) return
    const first = buffer[0]
    if (afterSeq < seq && first !== undefined && first.seq <= afterSeq + 1) {
      for (const batch of buffer) if (batch.seq > afterSeq) send(rebuild(batch))
      return
    }
    sendSnapshot('resume-gap')
  }

  /** docketship#4713: logs and answers a message the agent cannot parse. The line holds no part of the body (a parse error quotes it), and the unvalidated requestId is kept to one short line. */
  function refuseUnparsed(requestId: string, why: string, message: string): void {
    options.log(`unparsed message (${why}) replied error invalid (request ${requestId.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').slice(0, 100)})`)
    reply(requestId, { ok: false, code: 'invalid', message })
  }

  async function onMessage(data: string): Promise<void> {
    let raw: unknown
    try {
      raw = JSON.parse(data)
    } catch {
      refuseUnparsed('unknown', 'not JSON', 'message is not JSON')
      return
    }
    const parsed = HubToAgentSchema.safeParse(raw)
    if (!parsed.success) {
      refuseUnparsed(requestIdOf(raw), 'fails the hub message schema', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '))
      return
    }
    const command = parsed.data
    // docketship#2292: the hub names the optional messages it accepts; the agent sends none the hub has not named.
    if (command.kind === 'welcome') {
      hubAccepts = new Set(command.accepts)
      hubSalt = command.usageSalt
      // #2364: the first samples go out with the welcome, so the hub does not wait a full interval for tokens.
      if (hubAccepts.has('samples')) void sampleNow()
      return
    }
    if (command.kind === 'resume') {
      await enqueue(() => resume(command.afterSeq))
      return
    }
    // docketship#4618, #4663: every hub command is logged when it arrives and when it is answered, so the log shows what the agent was running while the hub waited. A `check` line also names the check, the PR and the sha.
    const label = command.kind === 'check' ? `check ${command.check} ${command.repo}#${command.pr}@${command.sha.slice(0, 7)}` : command.kind
    const logCommand = (what: string): void => options.log(`${label} ${what} (request ${command.requestId})`)
    const answer = (message: AgentToHubMessage): void => {
      const open = connected
      send(message)
      if (message.kind === 'reply') logCommand(`${open ? 'replied' : 'reply not sent, no hub connection:'} ${message.ok ? 'ok' : `error ${message.error.code}: ${message.error.message.split('\n')[0]}`}`)
    }
    logCommand('received')
    const known = replies.get(command.requestId)
    if (known !== undefined) {
      answer(await known)
      return
    }
    const pending = (async (): Promise<AgentToHubMessage> => {
      try {
        const result = await options.commands.run(command, held, options.machineId, (step) => {
          if (hubAccepts.has('launch-progress')) send({ v: 1, kind: 'launch-progress', requestId: command.requestId, step })
        })
        return replyOf(command.requestId, { ok: true, ...result })
      } catch (error) {
        const code = error instanceof CommandError ? error.code : 'internal'
        return replyOf(command.requestId, { ok: false, code, message: error instanceof Error ? error.message : String(error), outcome: error instanceof CommandError ? error.outcome : undefined })
      }
    })()
    replies.set(command.requestId, pending)
    while (replies.size > REPLY_MEMORY) {
      const oldest = replies.keys().next()
      if (oldest.done === true) break
      replies.delete(oldest.value)
    }
    answer(await pending)
  }

  /** A db-watch signal: one read, and signals that arrive while that read is queued or not yet started share it. */
  function onSignal(): void {
    if (stopped || signalQueued) return
    signalQueued = true
    void enqueue(async () => {
      signalQueued = false
      await pollNow()
    })
  }

  function schedulePoll(): void {
    if (pollMs <= 0 || stopped) return
    if (pollTimer !== undefined) timers.clearTimeout(pollTimer)
    pollTimer = timers.setTimeout(() => {
      void enqueue(pollNow).then(schedulePoll)
    }, degraded ? Math.min(degradedMs, pollMs) : pollMs)
  }

  /** Arms the watcher, first stopping any earlier one so a second `start()` leaves one handle. Returns false when no watcher could start. */
  function armWatch(): boolean {
    stopWatch?.()
    const arm = {}
    currentArm = arm
    // An error from a watcher that was already replaced or stopped says nothing about the current one.
    stopWatch = options.watch?.(onSignal, () => {
      if (currentArm === arm) onWatchError()
    })
    return stopWatch !== undefined
  }

  /** A watcher that failed after start: stop it, poll every `degradedPollMs`, and re-arm with backoff until one starts. */
  function onWatchError(): void {
    if (stopped || degraded) return
    stopWatch?.()
    stopWatch = undefined
    degraded = true
    rearmAttempt = 0
    schedulePoll()
    scheduleRearm()
  }

  function scheduleRearm(): void {
    const delay = Math.min(rearmBackoff.maxMs, rearmBackoff.baseMs * 2 ** rearmAttempt)
    rearmAttempt += 1
    rearmTimer = timers.setTimeout(() => {
      if (stopped) return
      if (!armWatch()) return scheduleRearm()
      degraded = false
      schedulePoll()
      // A write may have landed while no watcher ran.
      onSignal()
    }, delay)
  }

  function scheduleSync(): void {
    if (syncMs <= 0 || stopped || (options.registry === undefined && options.ledger === undefined)) return
    syncTimer = timers.setTimeout(() => {
      void enqueue(syncNow).then(scheduleSync)
    }, syncMs)
  }

  function scheduleReconnect(): void {
    if (stopped) return
    const delay = Math.min(backoff.maxMs, backoff.baseMs * 2 ** attempt)
    attempt += 1
    reconnectTimer = timers.setTimeout(connect, delay)
  }

  /** The hello's `commandKinds`: the commands this agent serves and, since #2256, the reports its reader fills. */
  function helloKinds(): string[] {
    return [...new Set([...(options.commands.kinds ?? []), ...(options.reader.kinds ?? []), 'welcome'])]
  }

  function connect(): void {
    if (stopped) return
    socket = options.createSocket(options.hubUrl, {
      onOpen() {
        attempt = 0
        connected = true
        hubAccepts = new Set()
        snapshotSent = false
        const registry = options.registry === undefined ? undefined : readLocal('registry', options.registry)
        send({ v: 1, kind: 'hello', machineId: options.machineId, agentVersion: options.agentVersion, t3EnvironmentId: options.t3EnvironmentId, bootId: options.bootId, lastSeq: seq, ...(registry === undefined ? {} : { registry: [...registry] }), commandKinds: helloKinds(), ...tailnetField(), ...cliPathField() })
        void enqueue(() => connectSnapshot(true))
        void enqueue(syncNow)
      },
      onMessage: (data) => void onMessage(data),
      onClose() {
        connected = false
        socket = null
        scheduleReconnect()
      },
    })
  }

  return {
    start() {
      stopped = false
      connect()
      degraded = false
      if (rearmTimer !== undefined) timers.clearTimeout(rearmTimer)
      armWatch()
      schedulePoll()
      scheduleSync()
      for (const kind of SAMPLE_KINDS) scheduleSample(kind)
    },
    stop() {
      stopped = true
      if (reconnectTimer !== undefined) timers.clearTimeout(reconnectTimer)
      if (pollTimer !== undefined) timers.clearTimeout(pollTimer)
      if (syncTimer !== undefined) timers.clearTimeout(syncTimer)
      if (rearmTimer !== undefined) timers.clearTimeout(rearmTimer)
      for (const timer of sampleTimers.values()) timers.clearTimeout(timer)
      sampleTimers.clear()
      stopWatch?.()
      stopWatch = undefined
      connected = false
      socket?.close()
      socket = null
    },
    poll: () => enqueue(pollNow),
    sync: () => enqueue(syncNow),
    sampleNow,
  }
}
