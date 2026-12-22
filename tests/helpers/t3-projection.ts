// #1453: the T3 projection tables the bridge reads, created once for every test that builds a fake `statev2.sqlite`.
import type { DatabaseSync } from 'node:sqlite'

export interface T3ProjectionShape {
  /** `orchestration_v2_projection_runs` leads with a `run_id` column (T3 builds that carry it); without it the table starts at `thread_id`. */
  runId?: boolean
  /** `orchestration_v2_projection_turn_items` carries a `run_id` after `thread_id`. */
  turnItemRunId?: boolean
  /** `orchestration_v2_projection_runtime_requests` ends with `created_at` and `resolved_at`. */
  runtimeRequestTimes?: boolean
  /** `orchestration_v2_projection_runtime_requests` also carries a `payload_json` column, where T3 keeps a resolved request's `answers`. */
  runtimeRequestPayload?: boolean
}

/** Creates the six tables the bridge reads (threads, runs, messages, runtime_requests, turn_items, subagents). A test inserts by position, so a column list here is a contract with those inserts. */
export function createT3Projection(db: DatabaseSync, shape: T3ProjectionShape = {}): void {
  db.exec('CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT)')
  db.exec(`CREATE TABLE orchestration_v2_projection_runs (${shape.runId === true ? 'run_id TEXT, ' : ''}thread_id TEXT, status TEXT, ordinal INTEGER, requested_at TEXT)`)
  db.exec('CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, streaming INTEGER, created_at TEXT, payload_json TEXT)')
  db.exec(`CREATE TABLE orchestration_v2_projection_runtime_requests (runtime_request_id TEXT PRIMARY KEY, thread_id TEXT, node_id TEXT, kind TEXT, status TEXT${shape.runtimeRequestTimes === true ? ', created_at TEXT, resolved_at TEXT' : ''}${shape.runtimeRequestPayload === true ? ', payload_json TEXT' : ''})`)
  db.exec(`CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT, ${shape.turnItemRunId === true ? 'run_id TEXT, ' : ''}node_id TEXT, type TEXT, ordinal INTEGER, payload_json TEXT, status TEXT, updated_at TEXT)`)
  db.exec('CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, status TEXT, child_thread_id TEXT)')
}

/** The `orchestration_v2_projection_threads` columns one reader selects, for a test of that reader alone. */
export type ThreadsTableKind =
  /** `thread_id`, `payload_json`: a reader of one thread's payload. */
  | 'payload-only'
  /** `thread_id`, `archived_at`, `deleted_at`, a NOT NULL `payload_json`: the worktree cleanup's live-thread read. */
  | 'worktree-liveness'
  /** `project_id` and `updated_at` as well, all NOT NULL as T3 declares them: the thread index and the thread-on-this lookup. */
  | 'indexed'

export function createThreadsTable(db: DatabaseSync, kind: ThreadsTableKind): void {
  if (kind === 'payload-only') db.exec('CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT)')
  else if (kind === 'worktree-liveness') db.exec('CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL)')
  else db.exec('CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL)')
}

/** Every table of T3's projection with the NOT NULL columns and the `payload_json` T3 declares, for the threads read model's own tests. */
export function createT3AsBuilt(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT NOT NULL,
      scripts_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      status TEXT NOT NULL, requested_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_run_attempts (attempt_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT NOT NULL,
      attempt_ordinal INTEGER NOT NULL, status TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT,
      ordinal INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_runtime_requests (runtime_request_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
      kind TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT,
      status TEXT NOT NULL, last_run_ordinal INTEGER, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL,
      child_thread_id TEXT);
  `)
}
