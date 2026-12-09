// docketship#2256: the threads T3 holds a pending runtime request for, read from T3's own database (the agent reports them to the hub).
import { ports } from '../ports/index.js'
import { defaultT3DbPath } from './db.js'

/** docketship#2685: the `runtime_request_id` of each pending `user_input` request of `threadId`, oldest first, which T3's `thread.user-input.dismiss` takes. Throws when the database or table cannot be read, so a dismiss never reads "unreadable" as "none pending". */
export function listPendingUserInputIdsFromDb(threadId: string, dbPath: string = defaultT3DbPath()): string[] {
  const db = ports().t3.openDb(dbPath, { readOnly: true, timeout: 250 })
  try {
    const rows = db.prepare("select runtime_request_id from orchestration_v2_projection_runtime_requests where thread_id = ? and status = 'pending' and kind = 'user_input' order by created_at").all(threadId) as Array<{ runtime_request_id: string }>
    return rows.map((row) => row.runtime_request_id)
  } finally {
    db.close()
  }
}

/** A handle that can run a SELECT: a `DatabaseSync`, or the reader's already-open read-only handle. */
export interface T3Queryable {
  prepare(sql: string): { all(...params: Array<string | number>): unknown[] }
}

const PENDING_THREADS_SQL = "select distinct thread_id from orchestration_v2_projection_runtime_requests where status = 'pending'"

/** The ids of every thread with a pending runtime request of any kind, as the bridge's hand guard reads them. Throws when the database or table cannot be read. `open` is a handle the caller already holds: the query runs on it and leaves it open. */
export function listPendingRequestThreadsFromDb(dbPath: string = defaultT3DbPath(), open?: T3Queryable): Set<string> {
  if (open !== undefined) return new Set((open.prepare(PENDING_THREADS_SQL).all() as Array<{ thread_id: string }>).map((row) => row.thread_id))
  const db = ports().t3.openDb(dbPath, { readOnly: true, timeout: 250 })
  try {
    return listPendingRequestThreadsFromDb(dbPath, db)
  } finally {
    db.close()
  }
}
