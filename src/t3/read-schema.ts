// #3307: the T3 projection tables and columns docketship reads, taken from the SQL in `src/t3/db.ts`. `docketship doctor` checks a T3 database
// against this list. A column read only through `json_extract(payload_json, ...)` is covered by `payload_json`; a column the readers probe for
// (`run_id`, `project_id`, `created_at` on runtime requests) is optional and stays out.

export const T3_READ_SCHEMA: Readonly<Record<string, readonly string[]>> = {
  orchestration_v2_projection_threads: ['thread_id', 'created_at', 'updated_at', 'archived_at', 'deleted_at', 'payload_json'],
  orchestration_v2_projection_runs: ['thread_id', 'status', 'ordinal', 'requested_at'],
  orchestration_v2_projection_messages: ['thread_id', 'message_id', 'role', 'streaming', 'created_at', 'payload_json'],
  orchestration_v2_projection_subagents: ['thread_id', 'status', 'child_thread_id'],
  orchestration_v2_projection_runtime_requests: ['thread_id', 'node_id', 'status', 'kind'],
  orchestration_v2_projection_turn_items: ['thread_id', 'node_id', 'type', 'status', 'ordinal', 'updated_at', 'turn_item_id', 'payload_json'],
  orchestration_v2_projection_provider_threads: ['payload_json'],
  orchestration_v2_projection_run_attempts: ['payload_json'],
}

/** Each missing piece as `table.column`, or `table (table)` for a table the database lacks. `columnsOf` answers null for an absent table. */
export function missingT3Columns(columnsOf: (table: string) => readonly string[] | null): string[] {
  const missing: string[] = []
  for (const [table, wanted] of Object.entries(T3_READ_SCHEMA)) {
    const have = columnsOf(table)
    if (have === null || have.length === 0) {
      missing.push(`${table} (table)`)
      continue
    }
    for (const column of wanted) if (!have.includes(column)) missing.push(`${table}.${column}`)
  }
  return missing
}
