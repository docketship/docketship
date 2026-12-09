// #1070: the one fake T3. `fakeT3()` returns the `T3Client` the bridge sends commands through (`t3`) and the `T3Port` its readers use (`port`:
// T3's sqlite file, T3's HTTP API, the desktop app), both behind one fault injector, so a test cuts T3 off for the commands and the reads at once.
// Faults on the client: `down` (T3Error, outcome `unreachable`, the command never left), `rate-limited` (T3Error, outcome `rejected`), `partial`
// (a read answers half its list; a write fails with an unknown outcome, as when the reply is lost), `slow`, `flapping` (down on odd calls).
import type { T3Client, T3Shell } from '../../../src/t3/client.js'
import { T3Error } from '../../../src/t3/errors.js'
import type { DeleteThreadInput, DispatchMessageInput, LaunchThreadInput, ScheduledTaskSummary, SettleThreadInput, UnwatchPullRequestInput } from '../../../src/t3/rpc.js'
import type { Fetch, T3Port } from '../../../src/ports/types.js'
import { faultInjector, httpAnswer, refusedFetch, type Fault, type FaultInjector } from './fault.js'
import { openFaultyDb } from './sqlite.js'

interface SeededThread {
  id: string
  projectId: string
  branch: string | null
  worktreePath?: string
  settledAt?: string
  lineage?: { relationshipToParent: string }
}

/** The client methods a test replaces. `shell` replaces the projects and threads before launches (launched threads are still appended when `lists` is true); `launchThread` replaces the accept step (its thread is still listed, but not recorded in `launched`). */
const CLIENT_METHODS = ['environment', 'assertProtocol', 'threadShell', 'threadDetail', 'messageReceipt', 'deleteThread', 'settleThread', 'dispatchMessage', 'interruptRun', 'unwatchPullRequest', 'listScheduledTasks', 'deleteScheduledTask', 'createProject'] as const

export interface FakeT3Options extends Partial<T3Client> {
  /** The projects `shell()` lists: a workspace root becomes `proj-<index>`. Default: none. */
  projects?: Array<string | { id: string; workspaceRoot: string }>
  /** Threads `shell()` lists before any launch. */
  seeded?: SeededThread[]
  /** `shell()` lists every thread `launchThread` accepted, as the real T3 does. Default false. */
  lists?: boolean
  /** A listed launched thread also carries its branch. */
  listBranch?: boolean
  /** `launchThread` throws a rejected T3Error with this message while it returns one. */
  refuses?: () => string | undefined
  /** `launchThread` throws what this returns for (input, call number). */
  reject?: (input: LaunchThreadInput, call: number) => Error | undefined
  /** A second `launchThread` with a known `commandId` answers the first thread with `existing: true`, as T3 does. */
  replays?: boolean
  /** Every `dispatchMessage` throws after recording the attempt. */
  failMessages?: boolean
  /** Scheduled tasks T3 holds. Given (even empty), the client also has `unwatchPullRequest`, `listScheduledTasks` and `deleteScheduledTask`. */
  scheduled?: Array<{ id: string; threadId: string | null; title: string }>
  /** What T3's HTTP API answers on `port.fetch`. Default: 404 `{}`. */
  http?: (url: string, init?: RequestInit) => Response | Promise<Response>
  fault?: Fault
  slowMs?: number
}

export interface FakeT3 {
  t3: T3Client
  port: T3Port
  fault: FaultInjector
  /** Every launch the client accepted, in order. */
  launched: LaunchThreadInput[]
  /** Every `launchThread` call, accepted or not. */
  calls: LaunchThreadInput[]
  /** Accepted launches by thread id. */
  threads: Map<string, LaunchThreadInput>
  deleted: DeleteThreadInput[]
  /** Settles T3 accepted. */
  settled: SettleThreadInput[]
  /** Every `settleThread` call, accepted or not. */
  settleAttempts: SettleThreadInput[]
  /** Messages T3 accepted. */
  turns: DispatchMessageInput[]
  /** Every `dispatchMessage` call, accepted or not. */
  dispatchAttempts: DispatchMessageInput[]
  unwatched: UnwatchPullRequestInput[]
  deletedTasks: string[]
  /** Every client call, in order, with the fault the fake was under when the call arrived. */
  attempts: Array<{ op: string; fault: Fault }>
  /** Arguments of every `open` the desktop app port ran. */
  appOpens: string[][]
  /** The thread ids `shell()` lists now. */
  listed(): string[]
}

const urlOf = (input: string | URL | Request): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)

export function fakeT3(opts: FakeT3Options = {}): FakeT3 {
  const injector = faultInjector({ fault: opts.fault ?? 'up', ...(opts.slowMs === undefined ? {} : { slowMs: opts.slowMs }) })
  const projects = (opts.projects ?? []).map((p, i) => (typeof p === 'string' ? { id: `proj-${i}`, workspaceRoot: p } : p))
  const launched: LaunchThreadInput[] = []
  const calls: LaunchThreadInput[] = []
  const threads = new Map<string, LaunchThreadInput>()
  const receipts = new Map<string, string>()
  const deleted: DeleteThreadInput[] = []
  const settled: SettleThreadInput[] = []
  const settleAttempts: SettleThreadInput[] = []
  const turns: DispatchMessageInput[] = []
  const dispatchAttempts: DispatchMessageInput[] = []
  const unwatched: UnwatchPullRequestInput[] = []
  const deletedTasks: string[] = []
  const appOpens: string[][] = []
  const attempts: FakeT3['attempts'] = []

  /** Applies the fault to one client call: throws for `down`, `rate-limited`, and a write under `partial`; returns true when a read is to answer half. */
  const gate = async (op: string, write: boolean): Promise<boolean> => {
    attempts.push({ op, fault: injector.mode() })
    const v = await injector.verdict()
    if (v === 'down') throw new T3Error('T3 unreachable: connect ECONNREFUSED 127.0.0.1:3773', { outcome: 'unreachable' })
    if (v === 'rate-limited') throw new T3Error('T3 RPC call failed: 429', { outcome: 'rejected' })
    if (v === 'partial' && write) throw new T3Error('T3 reply was cut off')
    return v === 'partial'
  }
  const half = <T>(list: T[]): T[] => list.slice(0, Math.floor(list.length / 2))
  const shellThreads = (): T3Shell['threads'] => [
    ...(opts.seeded ?? []).map((t) => ({ id: t.id, projectId: t.projectId, branch: t.branch, worktreePath: t.worktreePath ?? '/Users/beta/.t3/worktrees/widgets/ep-5', settledAt: t.settledAt ?? null, lineage: t.lineage })),
    ...listedThreads(),
  ]
  const listedThreads = (): T3Shell['threads'] =>
    opts.lists === true
      ? [...threads.values()].map((l) => ({ id: l.threadId, projectId: l.projectId, ...(opts.listBranch === true ? { branch: l.branch ?? l.newWorktree?.branch ?? null } : {}), worktreePath: l.worktreePath ?? null }))
      : []

  const t3: T3Client = {
    environment: async () => {
      await gate('environment', false)
      return { serverVersion: '0.9.0', orchestrationProtocolVersion: 2 }
    },
    assertProtocol: async () => {
      await gate('assertProtocol', false)
    },
    shell: async () => {
      const cutOff = await gate('shell', false)
      const base: T3Shell = opts.shell === undefined ? { projects, threads: shellThreads() } : await opts.shell()
      const shell: T3Shell = opts.shell === undefined || opts.lists !== true ? base : { ...base, threads: [...base.threads, ...listedThreads()] }
      return cutOff ? { projects: half(shell.projects), threads: half(shell.threads) } : shell
    },
    launchThread: async (input) => {
      calls.push(input)
      await gate('launchThread', true)
      const failure = opts.reject?.(input, calls.length)
      if (failure !== undefined) throw failure
      const refusal = opts.refuses?.()
      if (refusal !== undefined) throw new T3Error(refusal, { outcome: 'rejected' })
      if (opts.launchThread !== undefined) {
        const result = await opts.launchThread(input)
        threads.set(result.threadId, input)
        return result
      }
      if (opts.replays === true) {
        const known = receipts.get(input.commandId)
        if (known !== undefined) return { threadId: known, existing: true }
        receipts.set(input.commandId, input.threadId)
      }
      launched.push(input)
      threads.set(input.threadId, input)
      return { threadId: input.threadId }
    },
    deleteThread: async (input) => {
      await gate('deleteThread', true)
      deleted.push(input)
      return { sequence: deleted.length }
    },
    settleThread: async (input) => {
      settleAttempts.push(input)
      await gate('settleThread', true)
      settled.push(input)
      return { sequence: settled.length }
    },
    dispatchMessage: async (input) => {
      dispatchAttempts.push(input)
      await gate('dispatchMessage', true)
      if (opts.failMessages === true) throw new Error('T3 unreachable')
      turns.push(input)
      return { sequence: turns.length }
    },
    createProject: async () => {
      await gate('createProject', true)
      return { id: projects[0]?.id ?? 'p', workspaceRoot: projects[0]?.workspaceRoot ?? '/p' }
    },
    ...(opts.scheduled === undefined
      ? {}
      : {
          unwatchPullRequest: async (input: UnwatchPullRequestInput) => {
            await gate('unwatchPullRequest', true)
            unwatched.push(input)
            return { sequence: 1 }
          },
          listScheduledTasks: async (): Promise<ScheduledTaskSummary[]> => {
            const cutOff = await gate('listScheduledTasks', false)
            const tasks = (opts.scheduled ?? []).filter((t) => !deletedTasks.includes(t.id))
            return cutOff ? half(tasks) : tasks
          },
          deleteScheduledTask: async (input: { id: string }) => {
            await gate('deleteScheduledTask', true)
            deletedTasks.push(input.id)
            return { id: input.id }
          },
        }),
    ...Object.fromEntries(CLIENT_METHODS.filter((name) => opts[name] !== undefined).map((name) => [name, opts[name]])),
  }

  const rateLimited = (): Response => new Response('{"error":"rate limited"}', { status: 429 })
  const doFetch: Fetch = async (input, init) => {
    const v = await injector.verdict()
    if (v === 'down') throw refusedFetch()
    const url = urlOf(input)
    return httpAnswer(v, () => (opts.http === undefined ? new Response('{}', { status: 404 }) : opts.http(url, init)), rateLimited)
  }
  const port: T3Port = {
    fetch: doFetch,
    openDb: (path, options) => openFaultyDb(injector, path, options, 'empty'),
    app: {
      open: async (args) => {
        const v = await injector.verdict()
        if (v === 'down' || v === 'rate-limited') throw new Error(`open ${args.join(' ')}: T3 is not running`)
        appOpens.push([...args])
      },
      fetch: doFetch,
    },
  }

  return { t3, port, fault: injector, launched, calls, threads, deleted, settled, settleAttempts, turns, dispatchAttempts, unwatched, deletedTasks, attempts, appOpens, listed: () => (opts.lists === false ? [] : [...threads.keys()]) }
}
