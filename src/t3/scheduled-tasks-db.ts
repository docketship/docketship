// #1268: T3 0.1.5-nightly and later answer `Unknown request tag` to the `scheduledTasks.list` RPC. `createT3Client` uses this for the T3 on this machine (#4375).
// The `scheduled_tasks` table in T3's own database still names each task's thread; this reads it, read-only.
import { ports } from '../ports/index.js'
import { defaultT3DbPath } from './db.js'
import type { ScheduledTaskSummary } from './rpc.js'

/** docketship#4458: the `type` of a `schedule_json` value, or undefined when the text is not JSON or names no type. */
function scheduleType(json: string | null): string | undefined {
  if (json === null) return undefined
  try {
    const type: unknown = (JSON.parse(json) as { type?: unknown } | null)?.type
    return typeof type === 'string' ? type : undefined
  } catch {
    return undefined
  }
}

/** Every scheduled task in the local T3 database, as `scheduledTasks.list` returned it. Throws when the database or table cannot be read. `open`: a handle the caller already holds; the query runs on it and leaves it open. */
export function listScheduledTasksFromDb(dbPath: string = defaultT3DbPath(), open?: { prepare(sql: string): { all(): unknown[] } }): ScheduledTaskSummary[] {
  const db = open ?? ports().t3.openDb(dbPath, { readOnly: true, timeout: 250 })
  try {
    const rows = db.prepare('select task_id, title, thread_id, created_by, schedule_json from scheduled_tasks').all() as Array<{ task_id: string; title: string; thread_id: string | null; created_by: string | null; schedule_json: string | null }>
    return rows.map((row) => {
      const type = scheduleType(row.schedule_json)
      return { id: row.task_id, title: row.title, threadId: row.thread_id, ...(row.created_by === null ? {} : { createdBy: row.created_by }), ...(type === undefined ? {} : { scheduleType: type }) }
    })
  } finally {
    if (open === undefined && 'close' in db) db.close()
  }
}

/** The RPC list, with the database read for the one failure that means T3 has no such call. Any other failure (an unreachable T3, a timeout) is rethrown. */
export function withScheduledTasksFallback(
  list: () => Promise<ScheduledTaskSummary[]>,
  fromDb: () => ScheduledTaskSummary[] = listScheduledTasksFromDb,
): () => Promise<ScheduledTaskSummary[]> {
  return async () => {
    try {
      return await list()
    } catch (error) {
      if (error instanceof Error && error.message.includes('Unknown request tag')) return fromDb()
      throw error
    }
  }
}
