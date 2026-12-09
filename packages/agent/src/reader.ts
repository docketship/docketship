import type { AgentLinkThread } from '@docketship/contracts'
import { isLiveRun, type ThreadFacts } from '../../../src/core/model.js'
import { listPendingRequestThreadsFromDb, type T3Queryable } from '../../../src/t3/pending-requests-db.js'
import { listScheduledTasksFromDb } from '../../../src/t3/scheduled-tasks-db.js'
import { createT3Source } from './source/t3-source.js'
import { withT3Db } from '../../../src/t3/db.js'
import { mapThread, type ThreadDescriptor } from './thread-map.js'

const DEFAULT_BACKGROUND_TASKS_REFRESH_MS = 60_000
const DEFAULT_BACKGROUND_TASKS_COOLDOWN_MS = 15_000

export interface ThreadRead {
  threads: AgentLinkThread[]
  /** Why T3 could not be read (a `SourceProblem` kind); null for a good read. */
  problem: string | null
}

export interface ThreadReader {
  read(): Promise<ThreadRead>
  /** #2256: the report fields this reader fills, named in the hello's `commandKinds` (`pending-requests`). Absent: none. */
  kinds?: readonly string[]
}

export interface ThreadReaderOptions {
  dbPath: string
  now: () => Date
  warn: (message: string) => void
  /** Passed to `createT3Source`: whether a thread's worktree path exists, and the path that holds a branch. Default: the source's own (`existsSync`, `git worktree list`). */
  pathExists?: (path: string) => boolean
  worktreeHolder?: (path: string, branch: string) => string | null
  /** Passed to `createT3Source`: opens the database. Default: the source's own read-only open. Tests count statements through it. */
  open?: NonNullable<Parameters<typeof createT3Source>[0]>['open']
  /** Passed to `createT3Source`: milliseconds between whole-window reads. Default: the source's own (60 s). */
  fullReadEveryMs?: number
  /** #2066: called in each read that took the whole window (docketship#4022: the source says so, so the collection never trails the read on a clock of its own), so V8 returns the heap pages that read freed. Absent: never. */
  collectGarbage?: () => void
  /** Reads T3's live per-thread local background task counts (not stored in SQLite). Cached and throttled so T3's shell is not read on every SQLite delta. */
  backgroundTasks?: () => Promise<ReadonlyMap<string, number>>
  /** Milliseconds between periodic `backgroundTasks` refreshes. Default 60 s. */
  backgroundTasksRefreshMs?: number
  /** Minimum milliseconds between `backgroundTasks` refreshes triggered when a live run finishes. Default 15 s. */
  backgroundTasksCooldownMs?: number
}

/** #2066: thread ids per statement; SQLite's default limit is 32,766 bound parameters, and a smaller list keeps each result small. */
const DESCRIPTOR_CHUNK = 400

const DESCRIPTOR_SQL = `SELECT thread_id,
  json_extract(payload_json, '$.title') AS title,
  project_id,
  json_extract(payload_json, '$.worktreePath') AS worktree_path,
  json_extract(payload_json, '$.modelSelection') AS model_selection
  FROM orchestration_v2_projection_threads`

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/** The statement an open handle runs; `readDescriptors` and the reader's queries take it so one pass opens the database once. */
type DescriptorDb = Pick<T3Queryable, 'prepare'>

function queryDescriptors(db: DescriptorDb, threadIds: readonly string[]): Map<string, ThreadDescriptor> {
  const out = new Map<string, ThreadDescriptor>()
  for (let i = 0; i < threadIds.length; i += DESCRIPTOR_CHUNK) {
    const chunk = threadIds.slice(i, i + DESCRIPTOR_CHUNK)
    for (const row of db.prepare(`${DESCRIPTOR_SQL} WHERE thread_id IN (${chunk.map(() => '?').join(',')})`).all(...chunk) as Array<Record<string, unknown>>) {
      const id = str(row.thread_id)
      if (id !== null) out.set(id, { title: str(row.title), projectId: str(row.project_id), worktreePath: str(row.worktree_path), modelSelection: row.model_selection })
    }
  }
  return out
}

/**
 * #2066: the descriptors of the given threads only. The threads table holds every thread T3 ever made (4,673 on Mini) and the
 * report holds the 14-day window (2,539), so a whole-table read built an entry for each thread the agent then dropped, on every poll.
 * `open` is a handle the caller already holds: the query runs on it and leaves it open.
 */
export function readDescriptors(dbPath: string, threadIds: readonly string[], open?: DescriptorDb): Map<string, ThreadDescriptor> {
  if (open !== undefined) return queryDescriptors(open, threadIds)
  return withT3Db(dbPath, (db) => queryDescriptors(db, threadIds))
}

const sameDescriptor = (a: ThreadDescriptor, b: ThreadDescriptor): boolean =>
  a.title === b.title && a.projectId === b.projectId && a.worktreePath === b.worktreePath && JSON.stringify(a.modelSelection) === JSON.stringify(b.modelSelection)

/** A thread's descriptor as last read, and the `updatedAt` of the thread facts it was read for; `descriptor` is undefined when T3 held no row. */
interface HeldDescriptor {
  updatedAt: string
  descriptor: ThreadDescriptor | undefined
}

/** Reads T3's `statev2.sqlite` through the bridge's own `createT3Source` and maps each thread to the contract's shape. */
export function createT3ThreadReader(options: ThreadReaderOptions): ThreadReader & { heldDescriptorIds(): string[] } {
  const source = createT3Source({ dbPath: options.dbPath, now: options.now, warn: options.warn, reduceMessageText: true, ...(options.pathExists === undefined ? {} : { pathExists: options.pathExists }), ...(options.worktreeHolder === undefined ? {} : { worktreeHolder: options.worktreeHolder }), ...(options.open === undefined ? {} : { open: options.open }), ...(options.fullReadEveryMs === undefined ? {} : { fullReadEveryMs: options.fullReadEveryMs }) })
  // The inputs a mapped thread was built from: the cached descriptor object (compared by reference), the thread's tasks as text, its pending flag, and its local background task count.
  const mappedByFacts = new WeakMap<ThreadFacts, { descriptor: ThreadDescriptor | undefined; tasksKey: string; pending: boolean | undefined; bgCount: number | undefined; thread: AgentLinkThread }>()
  // Each reported thread's descriptor keyed by thread id and the `updatedAt` it was read at. A delta read queries only the threads whose `updatedAt` moved (or that are new); a whole-window read queries them all again.
  const descriptorCache = new Map<string, HeldDescriptor>()
  const refreshMs = options.backgroundTasksRefreshMs ?? DEFAULT_BACKGROUND_TASKS_REFRESH_MS
  const cooldownMs = options.backgroundTasksCooldownMs ?? DEFAULT_BACKGROUND_TASKS_COOLDOWN_MS
  let bgTasks: ReadonlyMap<string, number> = new Map()
  let lastBgReadAt = Number.NEGATIVE_INFINITY
  let prevLiveIds = new Set<string>()
  return {
    kinds: ['pending-requests'],
    /** Test hook: the thread ids whose descriptor the reader holds between passes. */
    heldDescriptorIds: (): string[] => [...descriptorCache.keys()],
    async read() {
      // `tasks`: a failed read leaves `scheduledTasks` out of every thread (unknown, not empty; the bridge's hand guard fails closed on it too).
      // `pending`: #2256, one read of the pending runtime requests; a failure leaves every flag out, which the hub reads as "a request may be pending".
      const pass: { descriptorsUnreadable: boolean; tasks: NonNullable<AgentLinkThread['scheduledTasks']> | null; pending: ReadonlySet<string> | null } = { descriptorsUnreadable: false, tasks: null, pending: null }
      // One database open per pass: the snapshot hands its read-only handle (and read transaction) to the three queries below.
      const snapshot = source.snapshot((db, read) => {
        try {
          const stale = read.threads.filter((t) => read.full === true || descriptorCache.get(t.threadId)?.updatedAt !== t.updatedAt).map((t) => t.threadId)
          const fresh = stale.length === 0 ? new Map<string, ThreadDescriptor>() : readDescriptors(options.dbPath, stale, db)
          const updatedAtOf = new Map(read.threads.map((t) => [t.threadId, t.updatedAt]))
          for (const id of stale) {
            const next = fresh.get(id)
            const prev = descriptorCache.get(id)?.descriptor
            // An unchanged descriptor keeps its object, so the mapped thread built from it is reused.
            descriptorCache.set(id, { updatedAt: updatedAtOf.get(id) ?? '', descriptor: next !== undefined && prev !== undefined && sameDescriptor(prev, next) ? prev : next })
          }
          for (const id of [...descriptorCache.keys()]) if (!updatedAtOf.has(id)) descriptorCache.delete(id)
        } catch (error) {
          options.warn(`agent: thread descriptors unreadable: ${String(error)}`)
          pass.descriptorsUnreadable = true
          return
        }
        try {
          // The link carries each task's id, title and thread only; the creator and schedule type (docketship#4458) stay on this machine.
          pass.tasks = listScheduledTasksFromDb(options.dbPath, db).map(({ id, title, threadId }) => ({ id, title, threadId }))
        } catch (error) {
          options.warn(`agent: scheduled tasks unreadable: ${String(error)}`)
        }
        try {
          pass.pending = listPendingRequestThreadsFromDb(options.dbPath, db)
        } catch (error) {
          options.warn(`agent: pending runtime requests unreadable: ${String(error)}`)
        }
      })
      if (snapshot.problem !== null) {
        descriptorCache.clear()
        return { threads: [], problem: snapshot.problem.kind }
      }
      if (pass.descriptorsUnreadable) return { threads: [], problem: 't3-schema-changed' }
      const { tasks, pending } = pass
      if (options.backgroundTasks !== undefined) {
        const nowMs = options.now().getTime()
        const liveNow = new Set<string>()
        let hasOpenEnded = false
        for (const t of snapshot.threads) {
          if (t.settledAt !== null || t.archivedAt !== null || t.deletedAt !== null || t.relationshipToParent === 'subagent') continue
          if (t.runs.some((r) => isLiveRun(r.status))) liveNow.add(t.threadId)
          else if (t.runs.length > 0) hasOpenEnded = true
        }
        let runJustEnded = false
        for (const id of prevLiveIds) {
          if (!liveNow.has(id)) { runJustEnded = true; break }
        }
        prevLiveIds = liveNow
        const elapsed = nowMs - lastBgReadAt
        const due = elapsed >= refreshMs || (runJustEnded && elapsed >= cooldownMs)
        if (due && (hasOpenEnded || bgTasks.size > 0)) {
          lastBgReadAt = nowMs
          try {
            bgTasks = await options.backgroundTasks()
          } catch (error) {
            options.warn(`agent: background tasks unreadable: ${String(error)}`)
          }
        }
      }
      const tasksByThread = new Map<string, NonNullable<AgentLinkThread['scheduledTasks']>>()
      for (const task of tasks ?? []) if (task.threadId !== null) tasksByThread.set(task.threadId, [...(tasksByThread.get(task.threadId) ?? []), task])
      const threads: AgentLinkThread[] = []
      for (const facts of snapshot.threads) {
        const descriptor = descriptorCache.get(facts.threadId)?.descriptor
        const threadTasks = tasks === null ? undefined : (tasksByThread.get(facts.threadId) ?? [])
        // #2066: the source hands back the same `facts` object for a thread that did not change, so its mapped thread (and the agent's digest of it) is reused.
        const pendingRequest = pending === null ? undefined : pending.has(facts.threadId)
        const bgCount = bgTasks.get(facts.threadId)
        // The descriptor is compared by reference (the cache keeps one object while it is unchanged), so a thread with no tasks serialises nothing.
        const tasksKey = threadTasks === undefined ? 'u' : threadTasks.length === 0 ? '' : JSON.stringify(threadTasks)
        const known = mappedByFacts.get(facts)
        if (known !== undefined && known.descriptor === descriptor && known.tasksKey === tasksKey && known.pending === pendingRequest && known.bgCount === bgCount) {
          threads.push(known.thread)
          continue
        }
        const mapped = mapThread(facts, descriptor, threadTasks, pendingRequest, bgCount)
        if (mapped === null) options.warn(`agent: thread ${facts.threadId} does not fit the link schema; skipped`)
        else {
          mappedByFacts.set(facts, { descriptor, tasksKey, pending: pendingRequest, bgCount, thread: mapped })
          threads.push(mapped)
        }
      }
      if (snapshot.full === true) options.collectGarbage?.()
      return { threads, problem: null }
    },
  }
}
