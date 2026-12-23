// docketship#350: `docketship server-stop --pid <pid>` watches the preview servers a thread started and stops them once the thread has been quiet long enough. It replaces the shell line `sleep 900; kill <pid>`,
// which could not see a pin. The command starts a detached copy of itself (`--watch <file>`) and returns. Once a minute the watcher reads the thread and the owner's limits from the hub, so a pin, an unpin or a
// new limit applies to a watcher that already runs. A failed read stops nothing.
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { isSettledRun } from '../../core/model.js'
import { DEFAULT_SERVER_STOP, serverStopDueAt, type ServerStopSetting } from '../../core/server-stop.js'
import { errorMessage } from '../../util/errors.js'

const USAGE = 'usage: docketship server-stop --pid <pid> [--pid <pid>] [--thread <id>]\n'
const POLL_MS = 60_000

/** One server process, with its start time and command as `ps` printed them when the watcher was armed. */
const WatchSchema = z.object({ threadId: z.string(), armedAt: z.number(), servers: z.array(z.object({ pid: z.number().int(), identity: z.string() })) })
export type ServerWatch = z.infer<typeof WatchSchema>

export interface ThreadState {
  pinned: boolean
  runs: Array<{ status: string; requestedAt: string | null }>
}

export interface ServerStopPorts {
  now(): number
  sleep(ms: number): Promise<void>
  threadId(): string | undefined
  /** The process's start time and command, or null when no process has the pid. */
  identity(pid: number): Promise<string | null>
  stop(pid: number): void
  /** The owner's limits, from the hub. Throws when the hub does not answer. */
  setting(): Promise<ServerStopSetting>
  /** The thread as the hub holds it, or null when it holds none by that id. Throws when the hub does not answer. */
  thread(threadId: string): Promise<ThreadState | null>
  /** Writes the watch file and returns its path. */
  saveWatch(text: string): string
  readWatch(path: string): string
  /** Starts the detached watcher on a watch file; returns its pid. */
  spawnWatcher(path: string): number
  /** Lists pids the session reaper leaves alone while this watch runs. */
  keep(path: string, pids: readonly number[]): void
  /** Removes the watch file and its keep list. */
  forget(path: string): void
}

/** The instant the thread last went quiet: now while a run is going, else the later of `since` and its newest run's request. */
export function quietSinceOf(runs: ThreadState['runs'], since: number, now: number): number {
  if (runs.some((run) => !isSettledRun(run.status))) return now
  return runs.reduce((latest, run) => Math.max(latest, Date.parse(run.requestedAt ?? '') || 0), since)
}

/** The servers of a watch still running as the process they were when it was armed. */
async function running(watch: ServerWatch, ports: ServerStopPorts): Promise<ServerWatch['servers']> {
  const found = await Promise.all(watch.servers.map(async (server) => ((await ports.identity(server.pid)) === server.identity ? server : null)))
  return found.filter((server) => server !== null)
}

/** Runs until every server is gone, or stops them when they are due. Returns the pids it signalled. */
export async function watchServers(watch: ServerWatch, ports: ServerStopPorts): Promise<number[]> {
  let quietSince = watch.armedAt
  let pinned: boolean | null = null
  for (;;) {
    await ports.sleep(POLL_MS)
    if ((await running(watch, ports)).length === 0) return []
    let setting: ServerStopSetting
    try {
      const thread = await ports.thread(watch.threadId)
      setting = await ports.setting()
      // A hub that has just started may hold no threads yet, so a thread it does not list keeps its last known pin.
      if (thread !== null) {
        pinned = thread.pinned
        quietSince = quietSinceOf(thread.runs, quietSince, ports.now())
      }
    } catch {
      continue
    }
    if (pinned === null) continue
    const dueAt = serverStopDueAt({ quietSince, pinned }, setting)
    if (dueAt === null || ports.now() < dueAt) continue
    const due = await running(watch, ports)
    for (const server of due) ports.stop(server.pid)
    return due.map((server) => server.pid)
  }
}

const count = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'}`

export async function serverStopMain(argv: readonly string[], io: { out(text: string): void; err(text: string): void }, ports: ServerStopPorts): Promise<number> {
  let values: { pid?: string[]; thread?: string; watch?: string }
  try {
    values = parseArgs({ args: [...argv], options: { pid: { type: 'string', multiple: true }, thread: { type: 'string' }, watch: { type: 'string' } } }).values
  } catch (error) {
    io.err(`${errorMessage(error)}\n${USAGE}`)
    return 2
  }
  if (values.watch !== undefined) {
    try {
      await watchServers(WatchSchema.parse(JSON.parse(ports.readWatch(values.watch))), ports)
    } finally {
      ports.forget(values.watch)
    }
    return 0
  }
  const pids = [...new Set((values.pid ?? []).map(Number))]
  if (pids.length === 0 || pids.some((pid) => !Number.isInteger(pid) || pid <= 1)) {
    io.err(USAGE)
    return 2
  }
  const threadId = values.thread ?? ports.threadId()
  if (threadId === undefined || threadId === '') {
    io.err(`no thread: T3CODE_THREAD_ID is not set, so name the thread with --thread\n${USAGE}`)
    return 2
  }
  const servers: ServerWatch['servers'] = []
  for (const pid of pids) {
    const identity = await ports.identity(pid)
    if (identity === null) {
      io.err(`no process has pid ${pid}; nothing was armed\n`)
      return 1
    }
    servers.push({ pid, identity })
  }
  const path = ports.saveWatch(JSON.stringify({ threadId, armedAt: ports.now(), servers } satisfies ServerWatch))
  const watcher = ports.spawnWatcher(path)
  ports.keep(path, [...pids, watcher])
  let read = true
  const setting = await ports.setting().catch(() => {
    read = false
    return DEFAULT_SERVER_STOP
  })
  const pinnedLimit = setting.pinnedHours === null ? 'never while the thread is pinned' : `after ${count(setting.pinnedHours, 'quiet hour')} while the thread is pinned`
  io.out(`Watching ${pids.length === 1 ? 'pid' : 'pids'} ${pids.join(', ')} (watcher pid ${watcher}). Stops after ${count(setting.minutes, 'quiet minute')}, ${pinnedLimit}.\n`)
  if (!read) io.err('The hub did not answer, so these are the default limits. The watcher stops nothing until the hub answers.\n')
  return 0
}
