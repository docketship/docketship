import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { ModelRef } from '../../src/launch/follow-up-model.js'

/**
 * The model one thread runs on in a fixture T3 database (`payload.modelSelection` of `orchestration_v2_projection_threads`), for the follow-up chain tests.
 * Undefined for a thread the table does not hold or one without a model. Throws, naming the database path, when the file is missing or cannot be read.
 */
export function readFixtureThreadModel(dbPath: string, threadId: string): ModelRef | undefined {
  if (!existsSync(dbPath)) throw new Error(`T3 database ${dbPath} not found`)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const row = db.prepare("SELECT json_extract(payload_json, '$.modelSelection') AS selection FROM orchestration_v2_projection_threads WHERE thread_id = ?").get(threadId)
    if (typeof row?.selection !== 'string') return undefined
    const { instanceId, model, options } = JSON.parse(row.selection) as ModelRef
    return { instanceId, model, ...(options === undefined ? {} : { options }) }
  } catch (error) {
    throw new Error(`T3 database ${dbPath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  } finally {
    db.close()
  }
}
