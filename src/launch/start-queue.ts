// docketship#537: Starts that arrive while the hub's thread cap is full wait in the `start-queue` record set, first come first served, and launch as threads end.
// This file holds the running-thread count the cap reads and the row decoration for a waiting press; `shared-start-queue.ts` holds the record helpers.
import type { Action, Row, SubjectKey, Work } from '../core/model.js'
import { currentThreadIdOf } from '../../packages/hub/src/rows/page-rows.js'

/** How many picker threads may do work at once when config sets no `maxThreads`. */
export const DEFAULT_MAX_THREADS = 4

/** The threads that hold a run slot: one per thread that a busy row is starting, working on or delegating, in any repo. A PR row that took its story's work shares the story's thread, so the thread counts once. */
export function runningThreadCount(rows: readonly Row[]): number {
  const threadIds = new Set<string>()
  for (const row of rows) for (const threadId of runningThreadsOf(row)) threadIds.add(threadId)
  return threadIds.size
}

const holdsSlot = (work: Work): boolean => work.kind === 'starting' || work.kind === 'working' || work.kind === 'delegating' || (work.kind === 'ended' && work.backgroundTasks === true)

/** The thread ids a row holds run slots with: the thread of a busy row that is starting, working or delegating, or one per such attempt on a story with an attempt group (docketship#4101). {@link runningThreadCount} counts these ids. */
export function runningThreadsOf(row: Row): string[] {
  if (row.attempts !== undefined) return row.attempts.filter((a) => holdsSlot(a.work)).map((a) => a.threadId)
  if (row.state.kind !== 'busy' || !holdsSlot(row.state.work)) return []
  const threadId = currentThreadIdOf(row)
  return threadId === null ? [] : [threadId]
}

/**
 * docketship#2703: the running-thread counts a caller keeps between passes, so a pick need not count them over every row. `total` is {@link runningThreadCount} of all rows the caller considers,
 * and `inRepo` is the same count over one repo's rows (`repo` in any letter case). A pick given these counts reads them instead of counting the rows it was handed.
 */
export interface RunningCounts {
  total: number
  inRepo(repo: string): number
}

/** The confirmation a Start now asks for: the press skips `maxThreads`, and the cap exists because parallel suites loaded the machine (reqts/start-queue.md). */
const START_NOW_CONFIRM = 'Start now ignores the maxThreads cap, so this thread runs beside the ones already running and may slow them'

/** What `decorateQueuedRows` reads of a queue: which presses wait, in launch order. The hub builds it from the keys of the `start-queue` record set. */
export interface QueueView {
  has(key: SubjectKey): boolean
  keys(): SubjectKey[]
  readonly total: number
}

/** The rows of `withQueuedRows`, for any list of rows: a queued row reads `Queued (N running)`, and a row that lists Start also lists Start now. The hub calls this on its derived rows. */
export function decorateQueuedRows<R extends Row>(rows: readonly R[], queue: QueueView): R[] {
  const running = queue.total === 0 ? 0 : runningThreadCount(rows)
  const first = queue.keys()[0]
  return rows.map((row) => {
    if (queue.has(row.key)) {
      const actions: Action[] = [{ op: 'cancel' }, { op: 'move-to-top', ...(row.key === first ? { disabled: 'this press is already first in line' } : {}) }, { op: 'start-now', confirm: START_NOW_CONFIRM }]
      return { ...row, presentation: { section: 'running' as const, label: `Queued (${running} running)`, primary: 'cancel' as const, actions } }
    }
    const start = row.presentation.actions.find((a) => a.op === 'start')
    if (start === undefined || start.disabled !== undefined) return row
    const startNow: Action = { op: 'start-now', confirm: start.confirm === undefined ? START_NOW_CONFIRM : `${start.confirm}; ${START_NOW_CONFIRM}` }
    const at = row.presentation.actions.indexOf(start)
    return { ...row, presentation: { ...row.presentation, actions: [...row.presentation.actions.slice(0, at + 1), startNow, ...row.presentation.actions.slice(at + 1)] } }
  })
}

