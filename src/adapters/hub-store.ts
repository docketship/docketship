// #2584 phase P1: `HubStore` (src/ports/hub-store.ts) on `node:sqlite`. WAL mode, one file. Statements are prepared once per SQL text. Every write runs in one
// `BEGIN IMMEDIATE` transaction, and listeners hear about it only after `COMMIT`, so a rolled-back write is never announced.
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync, SQLInputValue, SQLOutputValue, StatementSync } from 'node:sqlite'
import { z } from 'zod'
import { canonicalJson } from '../core/canonical-json.ts'
import { internStrings } from '../core/intern-strings.ts'
import {
  hubKey,
  type HubChangedPage,
  type HubCommit,
  type HubEdge,
  type HubId,
  type HubItem,
  type HubKind,
  type HubRowDue,
  type HubStore,
  type HubWriter,
  type OpenHubStoreOptions,
} from '../ports/hub-store.ts'
import { LESSON_STORED_STATES, type CuratorOutcome, type CuratorRun, type CuratorRunStore, type Lesson, type LessonFacts, type LessonPromotion, type LessonLaunch, type LessonRetiredWhy, type LessonStore, type LessonStoredState } from '../ports/lesson-store.ts'
import { nodeState } from './node.ts'
import { createMirrorLogStore } from './mirror-log-store.ts'
import { createScorecardStore } from './scorecard-store.ts'

/** Forward-only: a new schema change is a new entry with the next version. Never edit an entry that has shipped. */
const MIGRATIONS: readonly { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
CREATE TABLE hub_seq (id INTEGER PRIMARY KEY CHECK (id = 1), value INTEGER NOT NULL);
INSERT INTO hub_seq (id, value) VALUES (1, 0);
CREATE TABLE issues (repo TEXT NOT NULL, number INTEGER NOT NULL, data TEXT NOT NULL, seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (repo, number)) WITHOUT ROWID;
CREATE INDEX issues_seq ON issues (seq);
CREATE TABLE prs (repo TEXT NOT NULL, number INTEGER NOT NULL, data TEXT NOT NULL, seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (repo, number)) WITHOUT ROWID;
CREATE INDEX prs_seq ON prs (seq);
CREATE TABLE threads (machine TEXT NOT NULL, thread_id TEXT NOT NULL, data TEXT NOT NULL, seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (machine, thread_id)) WITHOUT ROWID;
CREATE INDEX threads_seq ON threads (seq);
CREATE TABLE ledger (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, subject TEXT NOT NULL, rule TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL, seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE INDEX ledger_seq ON ledger (seq);
CREATE TABLE "rows" (key TEXT PRIMARY KEY, data TEXT NOT NULL, deadline_at INTEGER, seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE INDEX rows_seq ON "rows" (seq);
CREATE INDEX rows_deadline_at ON "rows" (deadline_at);
CREATE TABLE edges (from_key TEXT NOT NULL, to_key TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY (from_key, to_key, kind)) WITHOUT ROWID;
CREATE INDEX edges_from ON edges (from_key, kind);
CREATE INDEX edges_to ON edges (to_key, kind);
CREATE TABLE cursors (consumer TEXT PRIMARY KEY, seq INTEGER NOT NULL);
CREATE TABLE leases (name TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at INTEGER NOT NULL);
`,
  },
  {
    // docketship#4070 (reqts/lessons.md § Tables): `id` is "L-" plus the row's decimal rowid. `lessons_text_repo` makes an exact `text` and `repo` repeat one row. The trigger refuses an UPDATE that names
    // an append-only column, so the rule holds for any writer of the file; code alone moves `state`, `seen`, the counters, `last_used_at` and `deadline_at`.
    version: 2,
    sql: `
CREATE TABLE lessons (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  title TEXT NOT NULL,
  repo TEXT NOT NULL,
  paths TEXT NOT NULL,
  source TEXT NOT NULL,
  state TEXT NOT NULL,
  seen INTEGER NOT NULL DEFAULT 1,
  helped INTEGER NOT NULL DEFAULT 0,
  harmed INTEGER NOT NULL DEFAULT 0,
  supersedes TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  deadline_at INTEGER,
  seq INTEGER NOT NULL
);
CREATE UNIQUE INDEX lessons_text_repo ON lessons (repo, text);
CREATE INDEX lessons_seq ON lessons (seq);
CREATE INDEX lessons_deadline_at ON lessons (deadline_at);
CREATE TRIGGER lessons_append_only BEFORE UPDATE OF text, title, repo, paths, source, supersedes, created_at ON lessons
BEGIN
  SELECT RAISE(ABORT, 'lessons: text, title, repo, paths, source, supersedes and created_at are append-only');
END;
CREATE VIRTUAL TABLE lessons_fts USING fts5(title, text, content='lessons', content_rowid='rowid');
CREATE TABLE lesson_events (lesson_id TEXT NOT NULL, kind TEXT NOT NULL, thread_id TEXT, story TEXT, at INTEGER NOT NULL);
CREATE INDEX lesson_events_lesson ON lesson_events (lesson_id, kind);
`,
  },
  {
    // docketship#4072 (reqts/lessons.md § Curator): one run per settled thread, and the model's reply stored under the hash of its input. `curator_runs` is the "record" that makes a restart resume a `pending` run and
    // skip a `final` one; `curator_replies` is the replay store.
    version: 3,
    sql: `
CREATE TABLE curator_runs (thread_id TEXT PRIMARY KEY, state TEXT NOT NULL, input_hash TEXT, outcome TEXT, at INTEGER NOT NULL);
CREATE INDEX curator_runs_state ON curator_runs (state);
CREATE TABLE curator_replies (input_hash TEXT PRIMARY KEY, reply TEXT NOT NULL, at INTEGER NOT NULL);
`,
  },
  {
    // docketship#4074 (reqts/lessons.md § Counters): a merge credits the lessons its story's launches carried, so `lesson_events` is read by story. Without this index the credit would scan every event of every lesson.
    version: 4,
    sql: `
CREATE INDEX lesson_events_story ON lesson_events (story, kind);
`,
  },
  {
    // docketship#4366 (reqts/lessons.md § State machine): `superseded_by` is the id of the row that replaced a `superseded` lesson. `supersedes` is append-only and lives on the new row, so a contradiction
    // that inserts no row (the add repeats a third lesson) had nowhere to record its replacement. Lessons a #4223 insert closed before this column existed take the id of the first row that names them.
    version: 5,
    sql: `
ALTER TABLE lessons ADD COLUMN superseded_by TEXT;
UPDATE lessons SET superseded_by = (SELECT n.id FROM lessons n WHERE n.supersedes = lessons.id ORDER BY n.rowid LIMIT 1) WHERE state = 'superseded';
`,
  },
  {
    // docketship#4075 (reqts/lessons.md § A lesson past the threshold shows a Promote to rule row): the rule PR a Promote opened, one row per lesson, found by (repo, number) when its webhook closes it; and why a
    // retired lesson was retired.
    version: 6,
    sql: `
ALTER TABLE lessons ADD COLUMN retired_why TEXT;
CREATE TABLE lesson_promotions (
  lesson_id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  pr_url TEXT NOT NULL,
  rule_path TEXT NOT NULL,
  since INTEGER NOT NULL,
  outcome TEXT NOT NULL
);
CREATE INDEX lesson_promotions_pr ON lesson_promotions (repo COLLATE NOCASE, pr_number);
CREATE INDEX lessons_state ON lessons (state, helped);
`,
  },
  {
    // docketship#4095 (reqts/agent-scorecard.md): one row per repo, UTC day and metric. `scorecard_seen` holds each added event key, so a replayed event adds nothing; `scorecard_fact` holds what a later event needs about one subject.
    version: 7,
    sql: `
CREATE TABLE scorecard_day (repo TEXT NOT NULL, day TEXT NOT NULL, metric TEXT NOT NULL, hits INTEGER NOT NULL, total INTEGER NOT NULL, sum_ms INTEGER NOT NULL, PRIMARY KEY (repo, day, metric)) WITHOUT ROWID;
CREATE TABLE scorecard_seen (event_key TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE scorecard_fact (subject TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (subject, name)) WITHOUT ROWID;
`,
  },
  {
    // docketship#4098 (reqts/agent-scorecard.md, "Each repo has a drill-down"): the events behind a day row, one per counted event key, for the drill-down's list of PRs.
    version: 8,
    sql: `
CREATE TABLE scorecard_event (event_key TEXT PRIMARY KEY, repo TEXT NOT NULL, day TEXT NOT NULL, metric TEXT NOT NULL, number INTEGER NOT NULL, title TEXT, detail TEXT, hit INTEGER NOT NULL, sum_ms INTEGER NOT NULL) WITHOUT ROWID;
CREATE INDEX scorecard_event_repo_day ON scorecard_event (repo, day);
`,
  },
  {
    // docketship#4855 (reqts/lessons.md § A lesson past the threshold promotes with no press): the one promote thread of a lesson. A row with no `deadline` only counts failed launches.
    version: 9,
    sql: `
CREATE TABLE lesson_promote_threads (
  lesson_id TEXT PRIMARY KEY,
  thread_id TEXT,
  rule_path TEXT NOT NULL,
  branch TEXT NOT NULL,
  since INTEGER NOT NULL,
  deadline INTEGER,
  failures INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX lesson_promote_threads_branch ON lesson_promote_threads (branch);
`,
  },
  {
    // docketship#5591 (reqts/hub-event-derive.md, "Storage"): the GitHub mirror's per-repo meta (default branch, marker refs, run PRs; `repo` is lowercase) and its change log (`cursor` rises by one per change and never repeats), moved from the state store.
    version: 10,
    sql: `
CREATE TABLE mirror_meta (repo TEXT PRIMARY KEY, data TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE mirror_changes (cursor INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL);
`,
  },
  {
    // docketship#409 (reqts/audit-scores.md, "Drift and launch"): one row per repo, UTC day and audit, for the night's launch or skipped launch (the limit that stopped it).
    version: 11,
    sql: `
CREATE TABLE scorecard_audit_event (repo TEXT NOT NULL, day TEXT NOT NULL, audit TEXT NOT NULL, kind TEXT NOT NULL, limit_name TEXT, thread_id TEXT, detail TEXT NOT NULL, PRIMARY KEY (repo, day, audit)) WITHOUT ROWID;
`,
  },
]

const LATEST_SCHEMA = MIGRATIONS.reduce((latest, migration) => Math.max(latest, migration.version), 0)

/** Keys per `IN (...)` list in `dependents`, well under SQLite's bound-variable limit. */
const KEY_CHUNK = 400

/** The kinds in the order a commit lists them. */
const KINDS: readonly HubKind[] = ['issues', 'prs', 'threads', 'ledger', 'rows']

interface KindSpec {
  table: string
  keyColumns: readonly string[]
  /** Columns beside the key and `data`, in the order `metaValues` returns them. */
  metaColumns: readonly string[]
  /** SQL that builds the string key (`hubKey`) from the row's columns. */
  keyExpr: string
}

const SPECS: Record<HubKind, KindSpec> = {
  issues: { table: 'issues', keyColumns: ['repo', 'number'], metaColumns: [], keyExpr: "repo || '#' || number" },
  prs: { table: 'prs', keyColumns: ['repo', 'number'], metaColumns: [], keyExpr: "repo || '#' || number" },
  threads: { table: 'threads', keyColumns: ['machine', 'thread_id'], metaColumns: [], keyExpr: "machine || '/' || thread_id" },
  ledger: { table: 'ledger', keyColumns: ['id'], metaColumns: ['thread_id', 'subject', 'rule', 'status'], keyExpr: 'id' },
  rows: { table: '"rows"', keyColumns: ['key'], metaColumns: ['deadline_at'], keyExpr: 'key' },
}

/** The values of an id's key columns, in `keyColumns` order. */
function idValues(id: HubId<HubKind>): SQLInputValue[] {
  if ('repo' in id) return [id.repo, id.number]
  if ('machine' in id) return [id.machine, id.threadId]
  if ('key' in id) return [id.key]
  return [id.id]
}

/** The values of an item's meta columns, in `metaColumns` order. */
function metaValues(item: HubItem<HubKind>): SQLInputValue[] {
  if ('rule' in item) return [item.threadId, item.subject, item.rule, item.status]
  if ('deadlineAt' in item) return [item.deadlineAt]
  return []
}

const placeholders = (count: number): string => Array.from({ length: count }, () => '?').join(', ')
const whereKey = (spec: KindSpec): string => spec.keyColumns.map((column) => `${column} = ?`).join(' AND ')

function migrate(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)')
  const current = (): number => Number(db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_version').get()?.version ?? 0)
  const found = current()
  if (found > LATEST_SCHEMA) throw new Error(`hub store: the file's schema version ${found} is newer than this build's ${LATEST_SCHEMA}`)
  for (const migration of MIGRATIONS) {
    if (migration.version <= found) continue
    db.exec('BEGIN IMMEDIATE')
    try {
      // Another process may have applied it between the check above and this lock.
      if (current() < migration.version) {
        db.exec(migration.sql)
        db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(migration.version)
      }
      db.exec('COMMIT')
    } catch (error) {
      rollback(db)
      throw error
    }
  }
}

/** Ends a failed transaction. A rollback error is dropped because the error that caused it is the one worth reporting. */
function rollback(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK')
  } catch {
    // No transaction was open (the failure came before BEGIN completed, or COMMIT already closed it).
  }
}

const PathsSchema = z.array(z.string())
const isStoredState = (value: string): value is LessonStoredState => LESSON_STORED_STATES.some((state) => state === value)
const optionalNumber = (value: SQLOutputValue | undefined): number | null => (value === null || value === undefined ? null : Number(value))

const retiredWhyOf = (value: SQLOutputValue | undefined): LessonRetiredWhy | null => (value === 'harmed' || value === 'idle' || value === 'owner' ? value : null)
const isPromotionOutcome = (value: string): value is LessonPromotion['outcome'] => value === 'open' || value === 'merged' || value === 'closed'

/** One `lesson_promote_threads` row that has a deadline. */
const promoteThreadOf = (row: Record<string, SQLOutputValue>): LessonLaunch => ({
  threadId: row.thread_id === null ? null : String(row.thread_id),
  rulePath: String(row.rule_path),
  branch: String(row.branch),
  since: Number(row.since),
  deadline: Number(row.deadline),
})

/** One `lesson_promotions` row. A stored `outcome` outside the set means the file was written by something else, so the read throws. */
function promotionOf(row: Record<string, SQLOutputValue>): LessonPromotion {
  const outcome = String(row.outcome)
  if (!isPromotionOutcome(outcome)) throw new Error(`hub store: the promotion of ${String(row.lesson_id)} holds the unknown outcome "${outcome}"`)
  return { pr: { repo: String(row.repo), number: Number(row.pr_number), url: String(row.pr_url) }, rulePath: String(row.rule_path), since: Number(row.since), outcome }
}

/** One `lessons` row as the service hands it out. A stored `state` outside the set means the file was written by something else, so the read throws. */
function lessonOf(row: Record<string, SQLOutputValue>): Lesson {
  const state = String(row.state)
  if (!isStoredState(state)) throw new Error(`hub store: lesson ${String(row.id)} holds the unknown state "${state}"`)
  return {
    id: String(row.id),
    text: String(row.text),
    title: String(row.title),
    repo: String(row.repo),
    paths: PathsSchema.parse(JSON.parse(String(row.paths))),
    source: JSON.parse(String(row.source)) as unknown,
    state,
    seen: Number(row.seen),
    helped: Number(row.helped),
    harmed: Number(row.harmed),
    supersedes: row.supersedes === null || row.supersedes === undefined ? null : String(row.supersedes),
    supersededBy: row.superseded_by === null || row.superseded_by === undefined ? null : String(row.superseded_by),
    retiredWhy: retiredWhyOf(row.retired_why),
    createdAt: Number(row.created_at),
    lastUsedAt: optionalNumber(row.last_used_at),
    deadlineAt: optionalNumber(row.deadline_at),
    seq: Number(row.seq),
  }
}

/** What one transaction has done so far; read after `COMMIT` to build the `onCommit` message. */
interface TxState {
  kinds: Set<HubKind>
  changed: boolean
  /** An edge was added or removed. An edge change publishes a commit with no kind, as before. */
  edgesChanged: boolean
  /**
   * #2764: each item this transaction gave a new seq, by `kind` and key, with the stored item as the transaction first found it. `null` means the item was absent or removed at the start, so any
   * write to it is a change. At the end, an item whose stored data and columns equal its start gets its start seq back: it ended the transaction unchanged.
   */
  starts: Map<string, TxStart | null>
  /** The counter inside this transaction, loaded on the first need and written back before `COMMIT`. */
  seq: number | undefined
}

/** A live item as a transaction first found it. */
interface TxStart {
  kind: HubKind
  keys: SQLInputValue[]
  data: SQLOutputValue
  seq: SQLOutputValue
  meta: SQLOutputValue[]
}

export function openHubStore(options: OpenHubStoreOptions): HubStore {
  const readOnly = options.readOnly === true
  if (options.path !== ':memory:' && !readOnly) mkdirSync(dirname(options.path), { recursive: true })
  const db = nodeState().openDb(options.path, { timeout: 2000, ...(readOnly ? { readOnly: true } : {}) })
  if (!readOnly) {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    migrate(db)
  }

  const onListenerError = options.onListenerError ?? ((error: unknown) => console.error('hub store: an onCommit listener threw', error))
  const listeners = new Set<(commit: HubCommit) => void>()
  const statements = new Map<string, StatementSync>()
  let inTransaction = false
  // docketship#3146: the lists the hub holds (threads, ledger records, mirror items) pool their short strings, as the sqlite store's decode does (#3013), so a project id on 13 threads or a thread id in a launch and its automation records is one heap string.
  const pooled = options.internStrings ?? true
  const decoded = (row: Record<string, SQLOutputValue>): unknown => {
    const value: unknown = JSON.parse(String(row.data))
    return pooled ? internStrings(value) : value
  }

  const sql = (text: string): StatementSync => {
    let statement = statements.get(text)
    if (statement === undefined) {
      statement = db.prepare(text)
      statements.set(text, statement)
    }
    return statement
  }
  const readSeq = (): number => Number(sql('SELECT value FROM hub_seq WHERE id = 1').get()?.value ?? 0)

  function writerFor(state: TxState): HubWriter {
    const nextSeq = (): number => {
      state.seq = (state.seq ?? readSeq()) + 1
      return state.seq
    }

    /** Sets the edges `fromKey` names to `edges`, writing only the differences. Returns whether any edge changed. */
    function setEdges(fromKey: string, edges: readonly HubEdge[]): boolean {
      const wanted = new Map(edges.map((edge) => [`${edge.kind}\0${edge.to}`, edge]))
      const have = new Map<string, HubEdge>()
      for (const row of sql('SELECT to_key, kind FROM edges WHERE from_key = ?').all(fromKey)) {
        const edge = { to: String(row.to_key), kind: String(row.kind) }
        have.set(`${edge.kind}\0${edge.to}`, edge)
      }
      let changed = false
      for (const [id, edge] of have) {
        if (wanted.has(id)) continue
        sql('DELETE FROM edges WHERE from_key = ? AND to_key = ? AND kind = ?').run(fromKey, edge.to, edge.kind)
        changed = true
      }
      for (const [id, edge] of wanted) {
        if (have.has(id)) continue
        sql('INSERT INTO edges (from_key, to_key, kind) VALUES (?, ?, ?)').run(fromKey, edge.to, edge.kind)
        changed = true
      }
      if (changed) state.edgesChanged = true
      return changed
    }

    /** Records the stored item as this transaction first found it, before the transaction's first write to that item. */
    function rememberStart(kind: HubKind, key: string, keys: SQLInputValue[], stored: Record<string, SQLOutputValue> | undefined): void {
      const id = `${kind}\0${key}`
      if (state.starts.has(id)) return
      const meta = stored === undefined ? [] : SPECS[kind].metaColumns.map((column) => stored[column] ?? null)
      state.starts.set(id, stored === undefined || stored.deleted === 1 ? null : { kind, keys, data: stored.data ?? null, seq: stored.seq ?? null, meta })
    }

    return {
      upsert<K extends HubKind>(kind: K, items: readonly HubItem<K>[]): string[] {
        const spec = SPECS[kind]
        const select = sql(`SELECT data, seq, deleted${spec.metaColumns.map((column) => `, ${column}`).join('')} FROM ${spec.table} WHERE ${whereKey(spec)}`)
        const insert = sql(`INSERT INTO ${spec.table} (${[...spec.keyColumns, ...spec.metaColumns].join(', ')}, data, seq, deleted) VALUES (${placeholders(spec.keyColumns.length + spec.metaColumns.length)}, ?, ?, 0)`)
        const replace = sql(`UPDATE ${spec.table} SET ${[...spec.metaColumns.map((column) => `${column} = ?`), 'data = ?', 'seq = ?', 'deleted = 0'].join(', ')} WHERE ${whereKey(spec)}`)
        const changedKeys: string[] = []
        for (const item of items) {
          const key = hubKey(item)
          const keys = idValues(item)
          const meta = metaValues(item)
          const json = canonicalJson(item.data)
          const stored: Record<string, SQLOutputValue> | undefined = select.get(...keys)
          const metaMoved = stored !== undefined && spec.metaColumns.some((column, index) => stored[column] !== meta[index])
          // A ledger column (thread, subject, rule, status) is part of the record's content, so a status move takes a new seq; a row's deadline alone does not.
          const isChange = stored === undefined || stored.deleted === 1 || stored.data !== json || (kind !== 'rows' && metaMoved)
          if (isChange) rememberStart(kind, key, keys, stored)
          if (stored === undefined) {
            insert.run(...keys, ...meta, json, nextSeq())
          } else if (isChange) {
            replace.run(...meta, json, nextSeq(), ...keys)
          } else if (metaMoved) {
            // A row's deadline moved with the data unchanged: store it with no new seq.
            sql(`UPDATE ${spec.table} SET ${spec.metaColumns.map((column) => `${column} = ?`).join(', ')} WHERE ${whereKey(spec)}`).run(...meta, ...keys)
          }
          if (isChange) changedKeys.push(key)
          if (item.edges !== undefined) setEdges(key, item.edges)
        }
        return changedKeys
      },

      remove<K extends HubKind>(kind: K, ids: readonly HubId<K>[]): string[] {
        const spec = SPECS[kind]
        const select = sql(`SELECT data, seq, deleted${spec.metaColumns.map((column) => `, ${column}`).join('')} FROM ${spec.table} WHERE ${whereKey(spec)}`)
        const tombstone = sql(`UPDATE ${spec.table} SET data = 'null', seq = ?, deleted = 1${kind === 'rows' ? ', deadline_at = NULL' : ''} WHERE ${whereKey(spec)}`)
        const removed: string[] = []
        for (const id of ids) {
          const keys = idValues(id)
          const stored = select.get(...keys)
          if (stored === undefined || stored.deleted === 1) continue
          const key = hubKey(id)
          rememberStart(kind, key, keys, stored)
          tombstone.run(nextSeq(), ...keys)
          setEdges(key, [])
          removed.push(key)
        }
        return removed
      },

      replaceEdges(fromKey: string, edges: readonly HubEdge[]): void {
        setEdges(fromKey, edges)
      },
    }
  }

  /**
   * #2764: gives an item that ends the transaction with its start data and columns its start seq back, and sets `state.kinds` and `state.changed` from the items that did change. The counter keeps the
   * seqs the intermediate writes drew, so no seq is reused; a reader sees the same row at the same seq it had before the transaction.
   */
  function settleNetChanges(state: TxState): void {
    state.kinds.clear()
    for (const [id, start] of state.starts) {
      const kind = KINDS.find((candidate) => id.startsWith(`${candidate}\0`))
      if (kind === undefined) continue
      if (start !== null) {
        const spec = SPECS[kind]
        const now = sql(`SELECT data, deleted${spec.metaColumns.map((column) => `, ${column}`).join('')} FROM ${spec.table} WHERE ${whereKey(spec)}`).get(...start.keys)
        const unchanged = now !== undefined && now.deleted === 0 && now.data === start.data && spec.metaColumns.every((column, index) => now[column] === start.meta[index])
        if (unchanged) {
          sql(`UPDATE ${spec.table} SET seq = ? WHERE ${whereKey(spec)}`).run(start.seq as SQLInputValue, ...start.keys)
          continue
        }
      }
      state.kinds.add(kind)
    }
    state.changed = state.edgesChanged || state.kinds.size > 0
  }

  function transaction<T>(work: (tx: HubWriter) => T): T {
    if (inTransaction) throw new Error('hub store: a transaction is already open; write through the writer the transaction callback receives')
    inTransaction = true
    const state: TxState = { kinds: new Set(), changed: false, edgesChanged: false, starts: new Map(), seq: undefined }
    let result: T
    try {
      db.exec('BEGIN IMMEDIATE')
      result = work(writerFor(state))
      settleNetChanges(state)
      if (state.seq !== undefined) sql('UPDATE hub_seq SET value = ? WHERE id = 1').run(state.seq)
      db.exec('COMMIT')
    } catch (error) {
      rollback(db)
      throw error
    } finally {
      inTransaction = false
    }
    if (state.changed) notify({ kinds: KINDS.filter((kind) => state.kinds.has(kind)), maxSeq: state.seq ?? readSeq() })
    return result
  }

  function notify(commit: HubCommit): void {
    for (const listener of [...listeners]) {
      try {
        listener(commit)
      } catch (error) {
        onListenerError(error)
      }
    }
  }

  function dependents(keys: readonly string[], kinds: readonly string[]): string[] {
    if (keys.length === 0 || kinds.length === 0) return []
    const given = new Set(keys)
    const linked = new Set<string>()
    const kindList = placeholders(kinds.length)
    for (let start = 0; start < keys.length; start += KEY_CHUNK) {
      const chunk = keys.slice(start, start + KEY_CHUNK)
      const list = placeholders(chunk.length)
      const rows = sql(
        `SELECT to_key AS other FROM edges WHERE from_key IN (${list}) AND kind IN (${kindList}) UNION SELECT from_key FROM edges WHERE to_key IN (${list}) AND kind IN (${kindList})`,
      ).all(...chunk, ...kinds, ...chunk, ...kinds)
      for (const row of rows) linked.add(String(row.other))
    }
    return [...linked].filter((key) => !given.has(key)).sort()
  }

  /** One `BEGIN IMMEDIATE` write for the lessons, scorecard and mirror log tables. It draws no `onCommit` notice: none is a `HubKind`. */
  function writeApart<T>(work: () => T): T {
    if (inTransaction) throw new Error('hub store: a transaction is already open; a lesson, scorecard or mirror log write cannot nest inside it')
    inTransaction = true
    try {
      db.exec('BEGIN IMMEDIATE')
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      rollback(db)
      throw error
    } finally {
      inTransaction = false
    }
  }
  /** The next value of the hub-wide counter, written back at once; the caller holds the write transaction. */
  const drawSeq = (): number => {
    sql('UPDATE hub_seq SET value = value + 1 WHERE id = 1').run()
    return readSeq()
  }
  const lessonRow = (id: string): Lesson | undefined => {
    const row = sql('SELECT * FROM lessons WHERE id = ?').get(id)
    return row === undefined ? undefined : lessonOf(row)
  }
  /** docketship#4366: the id of the same-repo `proposed` or `active` row `supersedes` names, other than `exceptId`; undefined for any other value. */
  const replaceableRow = (supersedes: string | undefined, repo: string, exceptId: string | null): string | undefined => {
    if (supersedes === undefined || supersedes === exceptId) return undefined
    const row = sql("SELECT id FROM lessons WHERE id = ? AND repo = ? AND state IN ('proposed', 'active')").get(supersedes, repo)
    return row === undefined ? undefined : String(row.id)
  }
  /** Sets the row `superseded`, drops its deadline and records the row that replaced it. The caller holds the write transaction. */
  const closeReplaced = (id: string, replacedBy: string): void => {
    sql("UPDATE lessons SET state = 'superseded', deadline_at = NULL, superseded_by = ?, seq = ? WHERE id = ?").run(replacedBy, drawSeq(), id)
  }
  const factsOf = (lesson: Lesson): LessonFacts => {
    const stories = sql("SELECT COUNT(DISTINCT story) AS n FROM lesson_events WHERE lesson_id = ? AND kind = 'helped'").get(lesson.id)
    const promotion = sql('SELECT * FROM lesson_promotions WHERE lesson_id = ?').get(lesson.id)
    const thread = sql('SELECT * FROM lesson_promote_threads WHERE lesson_id = ? AND deadline IS NOT NULL').get(lesson.id)
    return { lesson, distinctStories: Number(stories?.n ?? 0), promotion: promotion === undefined ? null : promotionOf(promotion), launch: thread === undefined ? null : promoteThreadOf(thread) }
  }
  const lessons: LessonStore = {
    add(input) {
      return writeApart(() => {
        const existing = sql('SELECT id, state FROM lessons WHERE repo = ? AND text = ?').get(input.repo, input.text)
        if (existing !== undefined) {
          const id = String(existing.id)
          sql('UPDATE lessons SET seen = seen + 1, seq = ? WHERE id = ?').run(drawSeq(), id)
          // docketship#4366: an add of a stored text that names a live row contradicts that row. The stored row takes its place; a closed one reopens as `proposed`, and the next sighting can make it `active`.
          const contradicted = replaceableRow(input.supersedes, input.repo, id)
          if (contradicted !== undefined) {
            closeReplaced(contradicted, id)
            if (existing.state === 'superseded' || existing.state === 'retired') sql("UPDATE lessons SET state = 'proposed', deadline_at = NULL, superseded_by = NULL, retired_why = NULL, seq = ? WHERE id = ?").run(drawSeq(), id)
          }
          const lesson = lessonRow(id)
          if (lesson === undefined) throw new Error(`hub store: lesson ${id} vanished inside its own transaction`)
          return { lesson, created: false }
        }
        const supersedes = replaceableRow(input.supersedes, input.repo, null) ?? null
        const inserted = sql(
          `INSERT INTO lessons (id, text, title, repo, paths, source, state, seen, helped, harmed, supersedes, created_at, last_used_at, deadline_at, seq)
           VALUES ('L-' || (SELECT COALESCE(MAX(rowid), 0) + 1 FROM lessons), ?, ?, ?, ?, ?, ?, 1, 0, 0, ?, ?, NULL, NULL, ?)`,
        ).run(input.text, input.title, input.repo, JSON.stringify(input.paths), JSON.stringify(input.source ?? null), input.state, supersedes, input.now, drawSeq())
        sql('INSERT INTO lessons_fts (rowid, title, text) VALUES (?, ?, ?)').run(inserted.lastInsertRowid, input.title, input.text)
        if (supersedes !== null) closeReplaced(supersedes, `L-${inserted.lastInsertRowid}`)
        const lesson = lessonRow(`L-${inserted.lastInsertRowid}`)
        if (lesson === undefined) throw new Error('hub store: the inserted lesson is not readable')
        return { lesson, created: true }
      })
    },
    supersede(id, replacedBy) {
      return writeApart(() => {
        const replacement = lessonRow(replacedBy)
        const target = replaceableRow(id, replacement?.repo ?? '', replacedBy)
        if (replacement === undefined || target === undefined) return undefined
        closeReplaced(target, replacedBy)
        return lessonRow(target)
      })
    },
    get: lessonRow,
    list({ repo, state, limit, skip }) {
      const where = `(? IS NULL OR repo = ?) AND (? IS NULL OR state = ?)`
      const args: SQLInputValue[] = [repo ?? null, repo ?? null, state ?? null, state ?? null]
      const total = Number(sql(`SELECT COUNT(*) AS n FROM lessons WHERE ${where}`).get(...args)?.n ?? 0)
      const rows = sql(`SELECT * FROM lessons WHERE ${where} ORDER BY rowid LIMIT ? OFFSET ?`).all(...args, limit, skip)
      return { lessons: rows.map(lessonOf), total }
    },
    setState(id, state) {
      return writeApart(() => {
        const changed = sql('UPDATE lessons SET state = ?, seq = ? WHERE id = ?').run(state, drawSeq(), id).changes
        return changed === 0 ? undefined : lessonRow(id)
      })
    },
    candidates(repo, match, limit) {
      if (match === '') return []
      const rows = sql(
        `SELECT l.* FROM lessons_fts JOIN lessons l ON l.rowid = lessons_fts.rowid
         WHERE lessons_fts MATCH ? AND l.repo = ? AND l.state NOT IN ('retired', 'superseded')
         ORDER BY bm25(lessons_fts), l.rowid LIMIT ?`,
      ).all(match, repo, limit)
      return rows.map(lessonOf)
    },
    matching(repo, match, limit) {
      if (match === '') return []
      const rows = sql(
        `SELECT l.* FROM lessons_fts JOIN lessons l ON l.rowid = lessons_fts.rowid
         WHERE lessons_fts MATCH ? AND (l.repo = '*' OR l.repo = ? COLLATE NOCASE) AND l.state = 'active'
         ORDER BY bm25(lessons_fts), l.rowid LIMIT ?`,
      ).all(match, repo, limit)
      return rows.map(lessonOf)
    },
    fetched(id, { threadId, now }) {
      return writeApart(() => {
        if (lessonRow(id) === undefined) return undefined
        sql('UPDATE lessons SET last_used_at = ?, seq = ? WHERE id = ?').run(now, drawSeq(), id)
        sql('INSERT INTO lesson_events (lesson_id, kind, thread_id, story, at) VALUES (?, ?, ?, NULL, ?)').run(id, 'fetched', threadId, now)
        return lessonRow(id)
      })
    },
    sight(id, { threadId, now, bumpSeen }) {
      return writeApart(() => {
        if (lessonRow(id) === undefined) return undefined
        sql('INSERT INTO lesson_events (lesson_id, kind, thread_id, story, at) VALUES (?, ?, ?, NULL, ?)').run(id, 'seen', threadId, now)
        if (bumpSeen) sql('UPDATE lessons SET seen = seen + 1, seq = ? WHERE id = ?').run(drawSeq(), id)
        const lesson = lessonRow(id)
        if (lesson === undefined) throw new Error(`hub store: lesson ${id} vanished inside its own transaction`)
        const distinctThreads = Number(sql("SELECT COUNT(DISTINCT thread_id) AS n FROM lesson_events WHERE lesson_id = ? AND kind = 'seen'").get(id)?.n ?? 0)
        return { lesson, distinctThreads }
      })
    },
    facts(id) {
      const lesson = lessonRow(id)
      return lesson === undefined ? undefined : factsOf(lesson)
    },
    cardFacts(minHelped) {
      const rows = sql("SELECT * FROM lessons WHERE state IN ('active', 'promoting') AND (state = 'promoting' OR helped >= ?) AND repo <> '*' ORDER BY rowid").all(minHelped)
      return rows.map((row) => factsOf(lessonOf(row)))
    },
    version() {
      return Number(sql('SELECT COALESCE(MAX(seq), 0) AS seq FROM lessons').get()?.seq ?? 0)
    },
    rulePathHeld(repo, rulePath, exceptId) {
      return sql("SELECT 1 AS found FROM lesson_promotions WHERE repo = ? COLLATE NOCASE AND rule_path = ? AND outcome = 'open' AND lesson_id <> ?").get(repo, rulePath, exceptId) !== undefined
    },
    promoting(id, { pr, rulePath, since, deadlineAt }) {
      return writeApart(() => {
        const state = lessonRow(id)?.state
        if (state !== 'active' && state !== 'promoting') return undefined
        sql("INSERT OR REPLACE INTO lesson_promotions (lesson_id, repo, pr_number, pr_url, rule_path, since, outcome) VALUES (?, ?, ?, ?, ?, ?, 'open')").run(id, pr.repo, pr.number, pr.url, rulePath, since)
        sql("UPDATE lessons SET state = 'promoting', deadline_at = ?, seq = ? WHERE id = ?").run(deadlineAt, drawSeq(), id)
        const lesson = lessonRow(id)
        return lesson === undefined ? undefined : factsOf(lesson)
      })
    },
    promoteThreadsAwaitingPr() {
      const rows = sql(
        `SELECT l.* FROM lesson_promote_threads t JOIN lessons l ON l.id = t.lesson_id
         WHERE t.thread_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM lesson_promotions p WHERE p.lesson_id = t.lesson_id) ORDER BY l.rowid`,
      ).all()
      return rows.flatMap((row) => {
        const facts = factsOf(lessonOf(row))
        return facts.launch === null ? [] : [{ ...facts, launch: facts.launch }]
      })
    },
    promoteThread(id, launch) {
      return writeApart(() => {
        const state = lessonRow(id)?.state
        if (state === undefined) return undefined
        sql(
          `INSERT INTO lesson_promote_threads (lesson_id, thread_id, rule_path, branch, since, deadline) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (lesson_id) DO UPDATE SET thread_id = excluded.thread_id, rule_path = excluded.rule_path, branch = excluded.branch, since = excluded.since, deadline = excluded.deadline`,
        ).run(id, launch.threadId, launch.rulePath, launch.branch, launch.since, launch.deadline)
        if (state !== 'active') return undefined
        sql("UPDATE lessons SET state = 'promoting', deadline_at = ?, seq = ? WHERE id = ?").run(launch.deadline, drawSeq(), id)
        const lesson = lessonRow(id)
        return lesson === undefined ? undefined : factsOf(lesson)
      })
    },
    promoteThreadFailed(id, { rulePath, branch, now, limit }) {
      return writeApart(() => {
        sql(
          `INSERT INTO lesson_promote_threads (lesson_id, rule_path, branch, since, failures) VALUES (?, ?, ?, ?, 1)
           ON CONFLICT (lesson_id) DO UPDATE SET failures = failures + 1`,
        ).run(id, rulePath, branch, now)
        const failures = Number(sql('SELECT failures FROM lesson_promote_threads WHERE lesson_id = ?').get(id)?.failures ?? 0)
        if (failures < limit) return false
        sql('UPDATE lesson_promote_threads SET deadline = ? WHERE lesson_id = ?').run(now, id)
        sql('UPDATE lessons SET seq = ? WHERE id = ?').run(drawSeq(), id)
        return true
      })
    },
    prClosed(repo, number, merged, head) {
      const held = sql('SELECT lesson_id FROM lesson_promotions WHERE repo = ? COLLATE NOCASE AND pr_number = ?').all(repo, number).map((row) => String(row.lesson_id))
      // docketship#4855: a promote thread's PR that closed before any pass recorded it is found by its branch.
      const unrecorded = held.length > 0 || head === undefined ? [] : sql(
        `SELECT t.lesson_id, t.rule_path, t.since FROM lesson_promote_threads t JOIN lessons l ON l.id = t.lesson_id
         WHERE t.branch = ? AND t.thread_id IS NOT NULL AND l.repo = ? COLLATE NOCASE AND NOT EXISTS (SELECT 1 FROM lesson_promotions p WHERE p.lesson_id = t.lesson_id)`,
      ).all(head.ref, repo)
      const found = [...held, ...unrecorded.map((row) => String(row.lesson_id))]
      // Most closed PRs are no rule PR: they write nothing and open no transaction.
      if (found.length === 0) return []
      return writeApart(() => {
        for (const row of unrecorded) {
          sql("INSERT INTO lesson_promotions (lesson_id, repo, pr_number, pr_url, rule_path, since, outcome) VALUES (?, ?, ?, ?, ?, ?, 'open')").run(String(row.lesson_id), repo, number, head!.url, String(row.rule_path), Number(row.since))
        }
        for (const id of found) {
          sql('UPDATE lesson_promotions SET outcome = ? WHERE lesson_id = ?').run(merged ? 'merged' : 'closed', id)
          if (merged) sql("UPDATE lessons SET state = 'promoted', deadline_at = NULL, retired_why = NULL, seq = ? WHERE id = ?").run(drawSeq(), id)
          else sql("UPDATE lessons SET state = CASE state WHEN 'promoting' THEN 'active' ELSE state END, deadline_at = NULL, seq = ? WHERE id = ?").run(drawSeq(), id)
        }
        return found
      })
    },
    retire(id, { why }) {
      return writeApart(() => {
        const changed = sql("UPDATE lessons SET state = 'retired', deadline_at = NULL, retired_why = ?, seq = ? WHERE id = ?").run(why, drawSeq(), id).changes
        return changed === 0 ? undefined : lessonRow(id)
      })
    },
    carried(ids, { threadId, story, now }) {
      writeApart(() => {
        for (const id of ids) {
          if (lessonRow(id) === undefined) continue
          sql('UPDATE lessons SET last_used_at = ?, seq = ? WHERE id = ?').run(now, drawSeq(), id)
          sql('INSERT INTO lesson_events (lesson_id, kind, thread_id, story, at) VALUES (?, ?, ?, ?, ?)').run(id, 'carried', threadId, story, now)
        }
      })
    },
    carriedFor(story) {
      const rows = sql("SELECT DISTINCT lesson_id FROM lesson_events WHERE kind = 'carried' AND story = ?").all(story)
      return rows.map((row) => String(row.lesson_id)).sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)))
    },
    carriedBriefs() {
      const rows = sql("SELECT DISTINCT lesson_id, story, thread_id FROM lesson_events WHERE kind = 'carried'").all()
      return rows.map((row) => ({ lessonId: String(row.lesson_id), story: String(row.story), threadId: String(row.thread_id) }))
    },
    carriedBrief(story, threadId) {
      const events = sql("SELECT lesson_id, thread_id FROM lesson_events WHERE kind = 'carried' AND story = ? ORDER BY at, rowid").all(story)
      const latest = events.at(-1)
      if (latest === undefined) return undefined
      const brief = events.some((event) => event.thread_id === threadId) ? String(threadId) : String(latest.thread_id)
      const ids = [...new Set(events.filter((event) => event.thread_id === brief).map((event) => String(event.lesson_id)))].sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)))
      const carried = ids.flatMap((id) => {
        const lesson = lessonRow(id)
        if (lesson === undefined) return []
        const at = sql("SELECT MAX(at) AS at FROM lesson_events WHERE lesson_id = ? AND kind = 'fetched' AND thread_id = ?").get(id, brief)?.at
        return [{ ...factsOf(lesson), fetchedAt: at === null || at === undefined ? null : Number(at) }]
      })
      return { threadId: brief, lessons: carried }
    },
    credit(story, { now }) {
      return writeApart(() => {
        const credited: string[] = []
        const carried = sql("SELECT DISTINCT lesson_id FROM lesson_events WHERE kind = 'carried' AND story = ?").all(story).map((row) => String(row.lesson_id)).sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)))
        for (const id of carried) {
          if (sql("SELECT 1 AS found FROM lesson_events WHERE lesson_id = ? AND kind = 'helped' AND story = ?").get(id, story) !== undefined) continue
          if (lessonRow(id) === undefined) continue
          sql('UPDATE lessons SET helped = helped + 1, seq = ? WHERE id = ?').run(drawSeq(), id)
          sql('INSERT INTO lesson_events (lesson_id, kind, thread_id, story, at) VALUES (?, ?, NULL, ?, ?)').run(id, 'helped', story, now)
          credited.push(id)
        }
        return credited
      })
    },
    harm(id, { threadId, now }) {
      return writeApart(() => {
        if (lessonRow(id) === undefined) return undefined
        const repeat = sql("SELECT 1 AS found FROM lesson_events WHERE lesson_id = ? AND kind = 'harmed' AND thread_id = ?").get(id, threadId) !== undefined
        if (!repeat) {
          sql('UPDATE lessons SET harmed = harmed + 1, seq = ? WHERE id = ?').run(drawSeq(), id)
          sql('INSERT INTO lesson_events (lesson_id, kind, thread_id, story, at) VALUES (?, ?, ?, NULL, ?)').run(id, 'harmed', threadId, now)
        }
        const lesson = lessonRow(id)
        if (lesson === undefined) throw new Error(`hub store: lesson ${id} vanished inside its own transaction`)
        return { lesson, bumped: !repeat }
      })
    },
  }

  const runOf = (row: Record<string, SQLOutputValue>): CuratorRun => {
    const state = String(row.state)
    if (state !== 'pending' && state !== 'final') throw new Error(`hub store: curator run ${String(row.thread_id)} holds the unknown state "${state}"`)
    return { state, inputHash: row.input_hash === null ? null : String(row.input_hash), outcome: row.outcome === null ? null : (JSON.parse(String(row.outcome)) as CuratorOutcome), at: Number(row.at) }
  }
  const curator: CuratorRunStore = {
    get(threadId) {
      const row = sql('SELECT * FROM curator_runs WHERE thread_id = ?').get(threadId)
      return row === undefined ? undefined : runOf(row)
    },
    put(threadId, run) {
      sql('INSERT INTO curator_runs (thread_id, state, input_hash, outcome, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (thread_id) DO UPDATE SET state = excluded.state, input_hash = excluded.input_hash, outcome = excluded.outcome, at = excluded.at').run(
        threadId,
        run.state,
        run.inputHash,
        run.outcome === null ? null : JSON.stringify(run.outcome),
        run.at,
      )
    },
    pending() {
      return sql("SELECT thread_id FROM curator_runs WHERE state = 'pending' ORDER BY thread_id").all().map((row) => String(row.thread_id))
    },
    reply(inputHash) {
      const row = sql('SELECT reply FROM curator_replies WHERE input_hash = ?').get(inputHash)
      return row === undefined ? undefined : (JSON.parse(String(row.reply)) as unknown)
    },
    putReply(inputHash, reply, at) {
      sql('INSERT OR REPLACE INTO curator_replies (input_hash, reply, at) VALUES (?, ?, ?)').run(inputHash, JSON.stringify(reply), at)
    },
  }

  const scorecard = createScorecardStore({ sql, write: writeApart })
  const mirror = createMirrorLogStore({ sql, write: writeApart })

  return {
    lessons,
    curator,
    scorecard,
    mirror,
    edgesFrom(fromKey) {
      return sql('SELECT to_key, kind FROM edges WHERE from_key = ?')
        .all(fromKey)
        .map((row) => ({ to: String(row.to_key), kind: String(row.kind) }))
    },
    edgeOwnersMentioning(text) {
      return sql('SELECT from_key FROM edges WHERE instr(lower(from_key), lower(?)) > 0 OR instr(lower(to_key), lower(?)) > 0 GROUP BY from_key ORDER BY from_key')
        .all(text, text)
        .map((row) => String(row.from_key))
    },
    upsert: (kind, items) => transaction((tx) => tx.upsert(kind, items)),
    remove: (kind, ids) => transaction((tx) => tx.remove(kind, ids)),
    replaceEdges: (fromKey, edges) => transaction((tx) => tx.replaceEdges(fromKey, edges)),
    transaction,

    changedSince(kind, cursor, limit): HubChangedPage {
      if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`hub store: changedSince limit must be a positive integer, got ${limit}`)
      const spec = SPECS[kind]
      const rows = sql(`SELECT ${spec.keyExpr} AS key, data, seq, deleted FROM ${spec.table} WHERE seq > ? ORDER BY seq LIMIT ?`).all(cursor, limit + 1)
      const page = rows.slice(0, limit)
      const items = page.map((row) => ({ key: String(row.key), data: JSON.parse(String(row.data)) as unknown, seq: Number(row.seq), deleted: row.deleted === 1 }))
      return { items, cursor: items.at(-1)?.seq ?? cursor, more: rows.length > limit }
    },

    listRepo(kind, repo) {
      return sql(`SELECT number, data FROM ${SPECS[kind].table} WHERE repo = ? AND deleted = 0 ORDER BY number`)
        .all(repo)
        .map((row) => ({ number: Number(row.number), data: decoded(row) }))
    },

    listMachine(machine) {
      return sql('SELECT thread_id, data FROM threads WHERE machine = ? AND deleted = 0 ORDER BY thread_id')
        .all(machine)
        .map((row) => ({ threadId: String(row.thread_id), data: decoded(row) }))
    },

    listLedger(prefix) {
      return sql('SELECT id, data FROM ledger WHERE substr(id, 1, ?) = ? AND deleted = 0 ORDER BY id')
        .all(prefix.length, prefix)
        .map((row) => ({ id: String(row.id), data: decoded(row) }))
    },

    repoItem(kind, repo, number) {
      const row = sql(`SELECT number, data FROM ${SPECS[kind].table} WHERE repo = ? AND number = ? AND deleted = 0`).get(repo, number)
      return row === undefined ? undefined : { number: Number(row.number), data: decoded(row) }
    },

    machineThread(machine, threadId) {
      const row = sql('SELECT thread_id, data FROM threads WHERE machine = ? AND thread_id = ? AND deleted = 0').get(machine, threadId)
      return row === undefined ? undefined : { threadId: String(row.thread_id), data: decoded(row) }
    },

    ledgerRecord(id) {
      const row = sql('SELECT id, data FROM ledger WHERE id = ? AND deleted = 0').get(id)
      return row === undefined ? undefined : { id: String(row.id), data: decoded(row) }
    },

    saveCursor(consumer, seq): void {
      sql('INSERT INTO cursors (consumer, seq) VALUES (?, ?) ON CONFLICT(consumer) DO UPDATE SET seq = excluded.seq').run(consumer, seq)
    },
    readCursor: (consumer) => Number(sql('SELECT seq FROM cursors WHERE consumer = ?').get(consumer)?.seq ?? 0),

    dependents,

    nextDeadline(): number | undefined {
      const next = sql('SELECT MIN(deadline_at) AS next FROM "rows"').get()?.next
      return next === null || next === undefined ? undefined : Number(next)
    },
    rowsDueBy(time): HubRowDue[] {
      return sql('SELECT key, data, deadline_at, seq FROM "rows" WHERE deadline_at <= ? ORDER BY deadline_at, key')
        .all(time)
        .map((row) => ({ key: String(row.key), data: JSON.parse(String(row.data)) as unknown, deadlineAt: Number(row.deadline_at), seq: Number(row.seq) }))
    },

    onCommit(listener): () => void {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },

    takeLease: (name, holder, ttlMs, now) =>
      sql(
        'INSERT INTO leases (name, holder, expires_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at WHERE leases.holder = excluded.holder OR leases.expires_at <= ?',
      ).run(name, holder, now + ttlMs, now).changes > 0,
    releaseLease: (name, holder) => sql('DELETE FROM leases WHERE name = ? AND holder = ?').run(name, holder).changes > 0,

    close(): void {
      statements.clear()
      db.close()
    },
  }
}
