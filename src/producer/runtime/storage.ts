// Ported from daemon/src/storage.ts (PICKOWN-3): the snapshot table only. The picker keeps its
// own picker.db; it never opens conductord's conductor.db.
import { ports, type DatabaseSync } from '../../ports/index.js'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

import { errorMessage } from '../../util/errors.js'
export type SnapshotStore = DatabaseSync

const SCHEMA = `
CREATE TABLE IF NOT EXISTS snapshot (
  source TEXT PRIMARY KEY,
  taken_at TEXT NOT NULL,
  body TEXT NOT NULL
);
-- INBOX-11: which row a started thread worked on (work-graph keys: story:, pr:, env:).
CREATE TABLE IF NOT EXISTS thread_subject (
  thread_id TEXT PRIMARY KEY,
  subject_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS thread_subject_key ON thread_subject (subject_key);
-- #311 (reqts/row-lifecycle.md §5.2): one record per thread launch. Its phase is derived from the record plus T3, so a restart loses nothing.
CREATE TABLE IF NOT EXISTS launch (
  thread_id    TEXT PRIMARY KEY,
  subject_key  TEXT NOT NULL,
  kind         TEXT NOT NULL,
  command_id   TEXT,
  attempts     INTEGER NOT NULL DEFAULT 1,
  branch       TEXT,
  args_json    TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  attempted_at TEXT NOT NULL,
  sent_at      TEXT,
  step         TEXT NOT NULL DEFAULT 'worktree',
  error_code   TEXT,
  error_text   TEXT,
  dismissed_at TEXT,
  failed_build TEXT
);
CREATE INDEX IF NOT EXISTS launch_subject ON launch (subject_key, created_at);
-- #313 (reqts/row-lifecycle.md §5.3): one record per automation action, written before the send. A crash between the write and the send counts the action as spent.
CREATE TABLE IF NOT EXISTS automation (
  thread_id  TEXT NOT NULL,
  rule       TEXT NOT NULL,
  "key"      TEXT,
  value      TEXT,
  at         TEXT NOT NULL,
  command_id TEXT NOT NULL,
  message_id TEXT,
  status     TEXT NOT NULL DEFAULT 'sent',
  attempts   INTEGER NOT NULL DEFAULT 1,
  attempted_at TEXT,
  payload_json TEXT
);
CREATE INDEX IF NOT EXISTS automation_thread ON automation (thread_id, rule);
-- #835: the model the bridge last sent each thread (its launch request or latest follow-up pick), so a follow-up overrides only a model the bridge set.
CREATE TABLE IF NOT EXISTS sent_model (
  thread_id   TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  model       TEXT NOT NULL,
  options_json TEXT
);
-- #315 (reqts/picker-page-rows.md): one snooze per subject. \`fingerprint\` is the core's fingerprint of the row's facts when it was snoozed; a row whose facts differ now wakes. A null \`until\` snoozes until the facts change.
CREATE TABLE IF NOT EXISTS snooze (
  subject_key TEXT PRIMARY KEY,
  until       TEXT,
  fingerprint TEXT NOT NULL
);
-- #315: the legacy snooze file's entries (snooze.json, keyed by the old option id) already imported, so an entry cleared after its import is not imported again.
CREATE TABLE IF NOT EXISTS snooze_import (
  legacy_id TEXT PRIMARY KEY
);
-- #896: what a viewer has seen. kind is ack (key: row key, value: the status it was acknowledged at), new-clicked or new-cleared (key: row key, value: 1). A write names the keys it changes, so two tabs never erase each other's rows; rows older than 30 days go on the next write (seen-store.ts).
CREATE TABLE IF NOT EXISTS seen (
  viewer TEXT NOT NULL,
  kind   TEXT NOT NULL,
  "key"  TEXT NOT NULL,
  value  TEXT NOT NULL,
  at     TEXT NOT NULL,
  PRIMARY KEY (viewer, kind, "key")
);
CREATE INDEX IF NOT EXISTS seen_at ON seen (at);
`

/** #530, #554: a picker.db created before `launch.sent_at` or `launch.step` existed keeps its old table, because `CREATE TABLE IF NOT EXISTS` does not alter it. */
function addColumnsMissingFromOlderDatabases(db: SnapshotStore): void {
  const columns = db.prepare('PRAGMA table_info(launch)').all()
  if (!columns.some((column) => column.name === 'sent_at')) db.exec('ALTER TABLE launch ADD COLUMN sent_at TEXT')
  // #835: a sent_model table from before the options column keeps its rows, which read as sent without options.
  if (!db.prepare('PRAGMA table_info(sent_model)').all().some((column) => column.name === 'options_json')) db.exec('ALTER TABLE sent_model ADD COLUMN options_json TEXT')
  // #896: an automation table from before the outbox keeps its rows, which read as sent once (nothing to retry).
  const automation = db.prepare('PRAGMA table_info(automation)').all()
  if (!automation.some((column) => column.name === 'status')) db.exec("ALTER TABLE automation ADD COLUMN status TEXT NOT NULL DEFAULT 'sent'")
  if (!automation.some((column) => column.name === 'attempts')) db.exec('ALTER TABLE automation ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1')
  if (!automation.some((column) => column.name === 'attempted_at')) db.exec('ALTER TABLE automation ADD COLUMN attempted_at TEXT')
  if (!automation.some((column) => column.name === 'payload_json')) db.exec('ALTER TABLE automation ADD COLUMN payload_json TEXT')
  // docketship#1932: the build id of the bridge that recorded a launch failure.
  if (!columns.some((column) => column.name === 'failed_build')) db.exec('ALTER TABLE launch ADD COLUMN failed_build TEXT')
  // #554: a launch already sent is past the worktree step, so the backfill reads it as `thread`.
  if (!columns.some((column) => column.name === 'step')) {
    db.exec("ALTER TABLE launch ADD COLUMN step TEXT NOT NULL DEFAULT 'worktree'")
    db.exec("UPDATE launch SET step = 'thread' WHERE sent_at IS NOT NULL")
  }
}

function open(location: string): SnapshotStore {
  const db = ports().state.openDb(location, { timeout: 250 })
  try {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec(SCHEMA)
    addColumnsMissingFromOlderDatabases(db)
  } catch (err) {
    db.close()
    throw err
  }
  return db
}

/**
 * Opens the snapshot database at `dbPath` for a handle that holds only caches. The snapshot is a cache, so a file that is
 * corrupt or unreadable does not stop the bridge: it warns once, naming the path, and returns an in-memory
 * store that lives until the process exits.
 */
export function openSnapshotStore(dbPath: string, warn: (message: string) => void = (message) => console.error(message)): SnapshotStore {
  try {
    mkdirSync(dirname(dbPath), { recursive: true })
    return open(dbPath)
  } catch (err) {
    warn(`[options] cannot open snapshot database ${dbPath}, running without a saved snapshot: ${errorMessage(err)}`)
    return open(':memory:')
  }
}
