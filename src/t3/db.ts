// #1411: T3's own database (`statev2.sqlite`). This module holds the path, how the database opens, and every query against its
// `orchestration_v2_projection_*` tables; the readers elsewhere in `src/` call these and map the rows.
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { SUBAGENT_DONE_STATUSES } from '../core/model.js'
import { ports } from '../ports/index.js'

/** Rows as the driver returns them; each reader checks the types of the columns it reads. */
type T3Rows = Array<Record<string, unknown>>

/** One query a snapshot read needs run; the driver answers it with the rows. */
export interface T3Query {
  sql: string
  params: Array<string | number>
}

/** Where T3 keeps its projection database; `T3_STATE_DB` overrides it. */
export function defaultT3DbPath(): string {
  return ports().env.get('T3_STATE_DB') || join(ports().env.home(), '.t3', 'userdata', 'statev2.sqlite')
}

/** Opens T3's database read-only, waiting up to `timeout` ms on a lock. The caller closes it. */
export function openT3Db(dbPath: string, timeout = 250): DatabaseSync {
  return ports().t3.openDb(dbPath, { readOnly: true, timeout })
}

/** Runs `fn` on a read-only handle and closes the handle after it returns or throws. Throws when the database cannot be opened. */
export function withT3Db<T>(dbPath: string, fn: (db: DatabaseSync) => T, options: { timeout?: number } = {}): T {
  const db = openT3Db(dbPath, options.timeout)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

/** `?, ?, ?` for `n` bound values. */
const marks =(n: number): string => Array.from({ length: n }, () => '?').join(', ')

const columnsOf = (db: DatabaseSync, table: string): string[] => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)

// ── Thread message and summary reads ─────────────────────────────────────────

/** Every finished assistant message of `threadIds`, oldest first, so the last row per thread is its newest. */
export function queryAssistantMessages(db: DatabaseSync, threadIds: string[]): T3Rows {
  const sql = `SELECT thread_id, message_id, json_extract(payload_json, '$.text') AS text FROM orchestration_v2_projection_messages
      WHERE thread_id IN (${marks(threadIds.length)}) AND role = 'assistant' AND streaming = 0
      ORDER BY created_at ASC, message_id ASC`
  return db.prepare(sql).all(...threadIds)
}

/** docketship#4631: every live `dk.` thread's branch, settle time and pull-request links, for the blocked-claims audit. `pull_requests` and `branch_pull_request` are JSON text. */
export function queryDkThreadSummaries(db: DatabaseSync): T3Rows {
  const sql = `SELECT thread_id, created_at,
        json_extract(payload_json, '$.settledAt') AS settled_at,
        json_extract(payload_json, '$.branch') AS branch,
        json_extract(payload_json, '$.pullRequests') AS pull_requests,
        json_extract(payload_json, '$.branchPullRequest') AS branch_pull_request
      FROM orchestration_v2_projection_threads
      WHERE substr(thread_id, 1, 3) = 'dk.' AND deleted_at IS NULL`
  return db.prepare(sql).all()
}

// ── Producer thread read (src/producer/common/t3db.ts) ───────────────────────

/** #481: a subagent in any other status is open (`isSubagentDone` in core/model.ts). */
const SUBAGENT_DONE_SQL = SUBAGENT_DONE_STATUSES.map((status) => `'${status}'`).join(', ')

/** #1875: the open-threads statement with its two `?` parameters (the workspace root twice; both null for every workspace), so a worker can run it as text. */
export const OPEN_THREADS_SQL = `
      SELECT t.thread_id, t.title, json_extract(t.payload_json, '$.branch') AS branch,
             json_extract(t.payload_json, '$.worktreePath') AS worktree_path, t.created_at, t.updated_at,
             json_extract(t.payload_json, '$.pullRequests') AS pull_requests_json,
             p.title AS project_title, p.workspace_root,
             (SELECT r.status FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id
               ORDER BY r.ordinal DESC LIMIT 1) AS run_status,
             (SELECT count(*) FROM orchestration_v2_projection_subagents s
               WHERE s.thread_id = t.thread_id AND s.status NOT IN (${SUBAGENT_DONE_SQL})) AS open_subagents,
             (SELECT json_extract(a.payload_json, '$.reason') FROM orchestration_v2_projection_run_attempts a
               JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id
               WHERE a.thread_id = t.thread_id ORDER BY r.ordinal DESC, a.attempt_ordinal DESC LIMIT 1) AS attempt_reason,
             (SELECT json_extract(i.payload_json, '$.failure.message') FROM orchestration_v2_projection_turn_items i
               WHERE i.run_id = (SELECT r.run_id FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id
                                  ORDER BY r.ordinal DESC LIMIT 1)
                 AND i.type = 'error' ORDER BY i.ordinal DESC, i.updated_at DESC LIMIT 1) AS run_error,
             (SELECT count(*) FROM orchestration_v2_projection_runtime_requests q
               WHERE q.thread_id = t.thread_id AND q.status = 'pending' AND q.kind = 'user_input') AS pending_user_input_count,
             (SELECT count(*) FROM orchestration_v2_projection_runtime_requests q
               WHERE q.thread_id = t.thread_id AND q.status = 'pending' AND q.kind <> 'user_input') AS pending_approval_count,
             (SELECT json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') FROM orchestration_v2_projection_provider_threads pt
               WHERE pt.thread_id = t.thread_id ORDER BY pt.updated_at DESC LIMIT 1) AS native_session_id
      FROM orchestration_v2_projection_threads t
      JOIN projection_projects p ON p.project_id = t.project_id
      WHERE t.archived_at IS NULL AND t.deleted_at IS NULL
        AND (? IS NULL OR p.workspace_root = ?)
      ORDER BY t.updated_at DESC`

/** Every open thread, optionally of one workspace, with its newest run, open subagents, pending requests and Claude session. */
export function queryOpenThreads(db: DatabaseSync, workspaceRoot: string | null): T3Rows {
  return db.prepare(OPEN_THREADS_SQL).all(workspaceRoot, workspaceRoot)
}

// ── Worktree cleanup (src/cli/commands/worktree-cleanup-cli.ts) ───────────────────────────

/** `worktreePath` of each thread that is neither settled, archived nor deleted. */
export function queryLiveWorktreePaths(db: DatabaseSync): T3Rows {
  return db
    .prepare(
      `SELECT json_extract(payload_json, '$.worktreePath') AS worktree_path FROM orchestration_v2_projection_threads
         WHERE archived_at IS NULL AND deleted_at IS NULL AND json_extract(payload_json, '$.settledAt') IS NULL
           AND json_extract(payload_json, '$.worktreePath') IS NOT NULL`,
    )
    .all()
}

/** `worktreePath` of every thread row that names one, settled or not. */
export function queryThreadWorktreePaths(db: DatabaseSync): T3Rows {
  return db
    .prepare(
      `SELECT json_extract(payload_json, '$.worktreePath') AS worktree_path FROM orchestration_v2_projection_threads
         WHERE deleted_at IS NULL AND json_extract(payload_json, '$.worktreePath') IS NOT NULL`,
    )
    .all()
}

// ── Audit (src/audit/t3-source.ts, src/audit/threads-report.ts) ──────────────

/** Top-level threads with activity in `[since, until)`. */
export function queryAuditThreads(db: DatabaseSync, since: string, until: string): T3Rows {
  return db.prepare(
    `select thread_id, created_at from orchestration_v2_projection_threads
       where updated_at >= ? and created_at < ? and json_extract(payload_json,'$.lineage.relationshipToParent') is null and deleted_at is null`,
  ).all(since, until)
}

/** A reader of one thread's turn items of the given types, oldest first; the statement is prepared once. */
export function prepareAuditItems(db: DatabaseSync, itemTypes: string): (threadId: string) => T3Rows {
  const statement = db.prepare(
    `select type, status, updated_at, payload_json from orchestration_v2_projection_turn_items where thread_id = ? and type in (${itemTypes}) order by ordinal`,
  )
  return (threadId) => statement.all(threadId)
}

/** Every open top-level thread with its newest run, pending requests, last messages and cancelled-question flag. */
export function queryAuditOpenThreads(db: DatabaseSync): T3Rows {
  // #1271: the cancelled-question read needs the request times; a database whose request table lacks them still yields threads.
  const requestColumns = columnsOf(db, 'orchestration_v2_projection_runtime_requests')
  const hasRequestTimes = requestColumns.includes('created_at') && requestColumns.includes('resolved_at')
  const questionCancelled = hasRequestTimes
    ? `exists (select 1 from orchestration_v2_projection_runtime_requests q
                  where q.thread_id = t.thread_id and q.kind = 'user_input' and q.status = 'cancelled' and q.resolved_at is not null
                    and not exists (select 1 from orchestration_v2_projection_runtime_requests n
                                     where n.thread_id = q.thread_id and n.kind = 'user_input' and n.created_at > q.created_at)
                    and not exists (select 1 from orchestration_v2_projection_messages m
                                     where m.thread_id = t.thread_id and m.role = 'assistant' and m.created_at > q.created_at)
                    and not exists (select 1 from orchestration_v2_projection_runs r
                                     where r.thread_id = t.thread_id and r.requested_at > q.resolved_at))`
    : '0'
  // #1307: the last-message read needs the message payload; a database whose message table lacks it still yields threads.
  const messageColumns = columnsOf(db, 'orchestration_v2_projection_messages')
  const lastAssistantText = messageColumns.includes('payload_json') && messageColumns.includes('streaming')
    ? `(select json_extract(m.payload_json, '$.text') from orchestration_v2_projection_messages m
           where m.thread_id = t.thread_id and m.role = 'assistant' and m.streaming = 0 order by m.created_at desc limit 1)`
    : 'null'
  // #1354: the nudge deadline reads the newest assistant message time and the newest message a person wrote.
  const lastAssistantAt = `(select m.created_at from orchestration_v2_projection_messages m where m.thread_id = t.thread_id and m.role = 'assistant' order by m.created_at desc limit 1)`
  const lastPersonMessageAt = `(select m.created_at from orchestration_v2_projection_messages m
           where m.thread_id = t.thread_id and m.role = 'user' and coalesce(json_extract(m.payload_json, '$.createdBy'), '') <> 'docketship' order by m.created_at desc limit 1)`
  return db.prepare(`
      select t.thread_id as thread_id,
             coalesce(json_extract(t.payload_json, '$.title'), '(untitled)') as title,
             t.updated_at as updated_at,
             (select r.status from orchestration_v2_projection_runs r where r.thread_id = t.thread_id order by r.ordinal desc limit 1) as newest_run,
             (select count(*) from orchestration_v2_projection_runtime_requests q where q.thread_id = t.thread_id and q.status = 'pending') as pending_requests,
             (${questionCancelled}) as question_cancelled,
             (${lastAssistantText}) as last_assistant_text,
             ${lastAssistantAt} as last_assistant_at,
             ${messageColumns.includes('payload_json') ? lastPersonMessageAt : 'null'} as last_person_message_at
      from orchestration_v2_projection_threads t
      where t.archived_at is null and t.deleted_at is null
        and json_extract(t.payload_json, '$.settledAt') is null
        and json_extract(t.payload_json, '$.lineage.parentThreadId') is null
        and coalesce(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
      order by t.updated_at desc`).all()
}

/** One row of a thread's transcript for the digest (docketship#4221): a user or assistant message, or a failed tool item. `text` is clipped in SQL, so a thread with megabytes of output reads a bounded string. */
export interface TranscriptRow {
  /** `user`, `assistant`, or the failed item's type (`command_execution`, `dynamic_tool`, `file_change`). */
  kind: string
  at: string
  /** A tool's name (`toolName`, else the item's title); null for a message. */
  name: string | null
  text: string | null
}

/** The most characters of one message or tool output the digest reads. */
const TRANSCRIPT_TEXT_CHARS = 20_000

/**
 * The messages of `threadId` the digest reads (every user message, and an assistant message only when it holds a `docketship:` line) and its failed tool items (`command_execution`, `dynamic_tool`, `file_change`), oldest first.
 * A failed item reads its `output`, or its `failure.message` when the output is empty. Messages sort before an item at the same timestamp.
 */
export function queryThreadTranscript(db: DatabaseSync, threadId: string): TranscriptRow[] {
  const messages = db.prepare(
    `SELECT role AS kind, created_at AS at, NULL AS name, substr(json_extract(payload_json, '$.text'), 1, ${TRANSCRIPT_TEXT_CHARS}) AS text
       FROM orchestration_v2_projection_messages
      WHERE thread_id = ? AND (role = 'user' OR (role = 'assistant' AND instr(json_extract(payload_json, '$.text'), 'docketship:') > 0))
      ORDER BY created_at, message_id`,
  ).all(threadId)
  const items = db.prepare(
    `SELECT type AS kind, updated_at AS at, COALESCE(json_extract(payload_json, '$.toolName'), json_extract(payload_json, '$.title')) AS name,
            substr(COALESCE(NULLIF(json_extract(payload_json, '$.output'), ''), json_extract(payload_json, '$.failure.message')), 1, ${TRANSCRIPT_TEXT_CHARS}) AS text
       FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ? AND status = 'failed' AND type IN ('command_execution', 'dynamic_tool', 'file_change')
      ORDER BY ordinal`,
  ).all(threadId)
  const rows = [...messages, ...items].map((row): TranscriptRow => ({
    kind: String(row.kind), at: String(row.at ?? ''), name: typeof row.name === 'string' ? row.name : null, text: typeof row.text === 'string' ? row.text : null,
  }))
  // A stable sort by timestamp: the message rows come first, so a message and an item at the same instant keep that order.
  return rows.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
}

// ── Snapshot queries (packages/agent/src/source/t3-source.ts `readAll`) ──────────────────────
// Each returns the SQL and its bound values; the snapshot driver runs them on this thread or on a worker thread (#510).

/** The `dk.` threads, whatever their age. */
export function dkThreadsQuery(): T3Query {
  return { sql: `SELECT thread_id FROM orchestration_v2_projection_threads WHERE substr(thread_id, 1, 3) = 'dk.'`, params: [] }
}

const THREAD_COLUMNS = `SELECT thread_id, created_at, updated_at, archived_at, deleted_at,
        json_extract(payload_json, '$.settledAt') AS settled_at,
        json_extract(payload_json, '$.lastVisitedAt') AS last_visited_at,
        json_extract(payload_json, '$.pinnedAt') AS pinned_at,
        json_extract(payload_json, '$.autoSettleDisabledAt') AS auto_settle_disabled_at,
        json_extract(payload_json, '$.snoozedUntil') AS snoozed_until,
        json_extract(payload_json, '$.opens.openedAt') AS opened_at,
        json_extract(payload_json, '$.branch') AS branch,
        json_extract(payload_json, '$.worktreePath') AS worktree_path,
        json_extract(payload_json, '$.lineage.parentThreadId') AS parent_thread_id,
        json_extract(payload_json, '$.lineage.relationshipToParent') AS relationship,
        json_extract(payload_json, '$.pullRequests') AS pull_requests,
        json_extract(payload_json, '$.branchPullRequest') AS branch_pull_request__ROOT__
      FROM orchestration_v2_projection_threads`

/** #2232: the thread's project checkout, as a column; only a database that has both `projection_projects.workspace_root` and `threads.project_id` is asked for it. */
const PROJECT_ROOT_COLUMN = ",\n        (SELECT p.workspace_root FROM projection_projects p WHERE p.project_id = orchestration_v2_projection_threads.project_id) AS workspace_root"
const threadColumns = (withProjectRoot: boolean): string => THREAD_COLUMNS.replace('__ROOT__', withProjectRoot ? PROJECT_ROOT_COLUMN : '')

/** 1 when the database can answer a project root per thread, 0 when it cannot (a database built before T3 projected projects, or a test fixture without them). */
export function projectRootProbeQuery(): T3Query {
  return {
    sql: `SELECT ((SELECT count(*) FROM pragma_table_info('projection_projects') WHERE name = 'workspace_root') = 1
                AND (SELECT count(*) FROM pragma_table_info('orchestration_v2_projection_threads') WHERE name = 'project_id') = 1) AS ok`,
    params: [],
  }
}

/** docketship#5398: one row when some thread holds an open time, so this T3 records them. A T3 that does stops at its first. */
export function recordsOpensQuery(): T3Query {
  return { sql: `SELECT 1 AS ok FROM orchestration_v2_projection_threads WHERE json_type(payload_json, '$.opens.openedAt') IN ('integer', 'real') LIMIT 1`, params: [] }
}

/** docketship#5398: one thread's open time and read mark. */
export function queryThreadSeen(db: DatabaseSync, threadId: string): Record<string, unknown> | undefined {
  return db.prepare("SELECT json_extract(payload_json, '$.opens.openedAt') AS opened_at, json_extract(payload_json, '$.lastVisitedAt') AS last_visited_at FROM orchestration_v2_projection_threads WHERE thread_id = ?").get(threadId)
}

/** Threads updated since `since`; a full read (`delta` false) also takes every `dk.` thread. */
export function recentThreadsQuery(delta: boolean, since: string, withProjectRoot = false): T3Query {
  return {
    sql: `${threadColumns(withProjectRoot)}
      WHERE ${delta ? 'updated_at > ?' : "updated_at >= ? OR substr(thread_id, 1, 3) = 'dk.'"}
      ORDER BY updated_at DESC, thread_id ASC`,
    params: [since],
  }
}

/** #991: open top-level non-dk threads last updated before `cutoff`, for the hand-settle pass. */
export function oldOpenThreadsQuery(cutoff: string, withProjectRoot = false): T3Query {
  return {
    sql: `${threadColumns(withProjectRoot)}
      WHERE updated_at < ? AND substr(thread_id, 1, 3) <> 'dk.'
        AND archived_at IS NULL AND deleted_at IS NULL
        AND json_extract(payload_json, '$.settledAt') IS NULL
        AND json_extract(payload_json, '$.lineage.parentThreadId') IS NULL
        AND coalesce(json_extract(payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'`,
    params: [cutoff],
  }
}

/** The column list of one projection table, for a database built before T3 added a column. */
export function projectionColumnsQuery(table: 'runs' | 'turn_items' | 'runtime_requests'): T3Query {
  return { sql: `PRAGMA table_info(orchestration_v2_projection_${table})`, params: [] }
}

/** Every run of `threadIds`, newest first. `hasRunId` and `hasItemRunId` say whether the run and turn-item tables carry `run_id`. */
export function runsQuery(threadIds: string[], hasRunId: boolean, hasItemRunId: boolean): T3Query {
  // #366: a database built before T3 projected `run_id` still yields a snapshot; its runs carry a null id.
  const runIdColumn = hasRunId ? 'run_id' : 'NULL'
  // #817: a failed run's newest `error` item, so the ending can tell a provider quota error from any other failure. Only failed runs are read.
  const runErrorColumn = hasRunId && hasItemRunId
    ? `CASE WHEN status = 'failed' THEN (SELECT json_extract(i.payload_json, '$.failure.message') FROM orchestration_v2_projection_turn_items i WHERE i.run_id = r.run_id AND i.type = 'error' ORDER BY i.ordinal DESC, i.updated_at DESC LIMIT 1) END`
    : 'NULL'
  return {
    sql: `SELECT thread_id, status, ordinal, requested_at, ${runIdColumn} AS run_id, ${runErrorColumn} AS run_error FROM orchestration_v2_projection_runs r WHERE thread_id IN (${marks(threadIds.length)}) ORDER BY thread_id, ordinal DESC`,
    params: threadIds,
  }
}

/** The newest `perThread` messages of each thread of `threadIds`. */
/**
 * The newest `perThread` messages of each thread. SQLite ranks the rows by their keys alone and parses `payload_json` only for the kept ones.
 * #4019: `blankUserText` returns '' for a user message, whose text the reduction (`reduceMessageText`) blanks anyway; the agent's 5-minute full read
 * took each user message's text, often a whole brief, into a JS string only to drop it.
 */
export function recentMessagesQuery(threadIds: string[], perThread: number, options: { blankUserText?: boolean } = {}): T3Query {
  const text = options.blankUserText === true ? `CASE WHEN m.role = 'assistant' THEN json_extract(m.payload_json, '$.text') ELSE '' END` : `json_extract(m.payload_json, '$.text')`
  return {
    sql: `SELECT m.thread_id, m.message_id, m.role, m.streaming, m.created_at, ${text} AS text, json_extract(m.payload_json, '$.createdBy') AS created_by
       FROM orchestration_v2_projection_messages m
       WHERE m.rowid IN (SELECT rowid FROM (
         SELECT rowid, ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY created_at DESC, message_id DESC) AS rn
         FROM orchestration_v2_projection_messages WHERE thread_id IN (${marks(threadIds.length)})) WHERE rn <= ${perThread})
       ORDER BY m.thread_id, m.created_at DESC, m.message_id DESC`,
    params: threadIds,
  }
}

/** docketship#5286: every user message of `threadIds`, over all of them, oldest first, with its creation source and author. No message text is read out. */
export function userMessageSourcesQuery(threadIds: string[]): T3Query {
  return {
    sql: `SELECT thread_id, message_id, json_extract(payload_json, '$.creationSource') AS source, json_extract(payload_json, '$.createdBy') AS created_by
        FROM orchestration_v2_projection_messages WHERE role = 'user' AND thread_id IN (${marks(threadIds.length)}) ORDER BY thread_id, created_at, message_id`,
    params: threadIds,
  }
}

/**
 * docketship#5286: the threads of `threadIds` with a runtime request of any kind that is neither pending nor cancelled: someone answered or approved it, and that writes no message.
 * docketship#315: with `hubMarks`, a request whose `answers` payload is a non-empty object of text values that each carry one of the marks is left out, because the hub gave it. Anything
 * else still counts: no answers, an answer that is not text, one text without a mark, and a payload that is not JSON.
 */
export function answeredRequestQuery(threadIds: string[], hubMarks: readonly string[] = []): T3Query {
  const hubGave = hubMarks.length === 0 ? '' : ` AND NOT (CASE WHEN json_valid(payload_json) AND json_type(payload_json, '$.answers') = 'object' THEN
        EXISTS (SELECT 1 FROM json_each(payload_json, '$.answers'))
        AND NOT EXISTS (SELECT 1 FROM json_each(payload_json, '$.answers') a WHERE a.type != 'text' OR NOT (${hubMarks.map(() => 'a.value LIKE ?').join(' OR ')}))
        ELSE 0 END)`
  return {
    sql: `SELECT DISTINCT thread_id FROM orchestration_v2_projection_runtime_requests WHERE status NOT IN ('pending', 'cancelled') AND thread_id IN (${marks(threadIds.length)})${hubGave}`,
    params: [...threadIds, ...hubMarks.map((mark) => `%${mark}%`)],
  }
}

/** #667: finished assistant messages of `threadIds` that may hold a `GOAL:` line. #4019: the `payload_json` test comes first, so SQLite parses the JSON of a message that holds the marker only. */
export function goalMessagesQuery(threadIds: string[]): T3Query {
  return {
    sql: `SELECT thread_id, json_extract(payload_json, '$.text') AS text FROM orchestration_v2_projection_messages
        WHERE role = 'assistant' AND streaming = 0 AND thread_id IN (${marks(threadIds.length)}) AND payload_json LIKE '%GOAL:%' AND text LIKE '%GOAL:%'`,
    params: threadIds,
  }
}

/** Every subagent of `threadIds`, in the order T3 wrote them. */
export function subagentsQuery(threadIds: string[]): T3Query {
  return {
    sql: `SELECT thread_id, status, child_thread_id FROM orchestration_v2_projection_subagents WHERE thread_id IN (${marks(threadIds.length)}) ORDER BY thread_id, rowid`,
    params: threadIds,
  }
}

/** Pending requests are few and the partial index on status = 'pending' serves this scan. */
export function pendingUserInputQuery(): T3Query {
  return { sql: `SELECT thread_id, node_id FROM orchestration_v2_projection_runtime_requests WHERE status = 'pending' AND kind = 'user_input'`, params: [] }
}

/** The questions of the newest `user_input_request` item on `nodeId`. */
export function questionItemQuery(nodeId: string): T3Query {
  return {
    sql: `SELECT json_extract(payload_json, '$.questions') AS questions FROM orchestration_v2_projection_turn_items WHERE node_id = ? AND type = 'user_input_request' ORDER BY ordinal DESC LIMIT 1`,
    params: [nodeId],
  }
}

/** docketship#822: threads whose newest `user_input` request was cancelled, with its question. Needs `created_at` and `resolved_at` on the request table. */
export function cancelledUserInputQuery(): T3Query {
  return {
    sql: `SELECT q.thread_id, q.created_at, q.resolved_at,
            (SELECT json_extract(i.payload_json, '$.questions') FROM orchestration_v2_projection_turn_items i WHERE i.node_id = q.node_id AND i.type = 'user_input_request' ORDER BY i.ordinal DESC LIMIT 1) AS questions
       FROM orchestration_v2_projection_runtime_requests q
      WHERE q.status = 'cancelled' AND q.kind = 'user_input' AND q.resolved_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests n WHERE n.thread_id = q.thread_id AND n.kind = 'user_input' AND n.created_at > q.created_at)`,
    params: [],
  }
}

/** The tool calls still running. T3's partial index on the tool types and open statuses serves this scan. */
export function openToolsQuery(): T3Query {
  return {
    sql: `SELECT thread_id, type, json_extract(payload_json, '$.toolName') AS tool_name, json_extract(payload_json, '$.startedAt') AS started_at
       FROM orchestration_v2_projection_turn_items
      WHERE type IN ('command_execution', 'dynamic_tool', 'subagent') AND status IN ('pending', 'running', 'waiting')
      ORDER BY ordinal`,
    params: [],
  }
}

/** #639: the newest turn item of each thread of `threadIds`. */
export function latestItemQuery(threadIds: string[]): T3Query {
  return {
    sql: `SELECT thread_id, updated_at FROM (
         SELECT thread_id, updated_at, ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY ordinal DESC, turn_item_id DESC) AS rn
         FROM orchestration_v2_projection_turn_items WHERE thread_id IN (${marks(threadIds.length)}))
       WHERE rn = 1`,
    params: threadIds,
  }
}

// ── Thread usage (src/usage/turn-usage.ts) ───────────────────────────────────

/** docketship#5026: the completed Claude turns after `since` (an ISO time) that carry a token count, oldest first and at most 1000: each turn's id, thread, provider instance and token fields. */
export function queryTurnUsageSince(db: DatabaseSync, since: string): T3Rows {
  const sql = `SELECT t.provider_turn_id AS id, t.thread_id, pt.provider_instance_id AS instance_id, t.completed_at,
        json_extract(t.payload_json, '$.turnTokenUsage.inputTokens') AS input_tokens,
        json_extract(t.payload_json, '$.turnTokenUsage.cachedInputTokens') AS cached_tokens,
        json_extract(t.payload_json, '$.turnTokenUsage.cacheCreationTokens') AS cache_creation_tokens,
        json_extract(t.payload_json, '$.turnTokenUsage.outputTokens') AS output_tokens,
        json_extract(t.payload_json, '$.turnTokenUsage.otherUsage.inputTokens') AS other_input_tokens,
        json_extract(t.payload_json, '$.turnTokenUsage.otherUsage.outputTokens') AS other_output_tokens,
        json_extract(t.payload_json, '$.turnTokenUsage.hasSubagents') AS has_subagents
      FROM orchestration_v2_projection_provider_turns t
      JOIN orchestration_v2_projection_provider_threads pt ON pt.provider_thread_id = t.provider_thread_id
      WHERE t.completed_at > ? AND pt.driver = 'claudeAgent' AND pt.provider_instance_id IS NOT NULL
        AND json_extract(t.payload_json, '$.turnTokenUsage') IS NOT NULL
      ORDER BY t.completed_at ASC LIMIT 1000`
  return db.prepare(sql).all(since)
}
