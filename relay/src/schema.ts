// LIVE-7 (#138): the relay's SQLite schema and the statements that prune the delivery log and the session table.
// tests/integration/relay.test.ts runs EXPLAIN QUERY PLAN on PRUNE_DELIVERIES against SCHEMA.

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS deliveries (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, repo TEXT, event TEXT, received_at INTEGER, pr INTEGER, issue INTEGER, updated_at TEXT, state TEXT, sender TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, user_id INTEGER, login TEXT, github_token TEXT, refresh_token TEXT, created_at INTEGER
  )`,
  // #1345: the last time the relay logged that no bridge covers a repo; one row per repo, deleted after an hour.
  'CREATE TABLE IF NOT EXISTS uncovered_logged (repo TEXT PRIMARY KEY, logged_at INTEGER)',
  // The 7-day prune runs on every append; without this index it scans every row.
  'CREATE INDEX IF NOT EXISTS deliveries_received_at ON deliveries (received_at)',
]

/** A table created before LIVE-265 has no `pr` column; `CREATE TABLE IF NOT EXISTS` leaves it that way. */
export const HAS_PR_COLUMN = "SELECT 1 FROM pragma_table_info('deliveries') WHERE name = 'pr'"
export const ADD_PR_COLUMN = 'ALTER TABLE deliveries ADD COLUMN pr INTEGER'

/** A table created before #359 has no `issue` or `updated_at` column; its rows replay with neither. */
export const HAS_ISSUE_COLUMN = "SELECT 1 FROM pragma_table_info('deliveries') WHERE name = 'issue'"
export const ADD_ISSUE_COLUMN = 'ALTER TABLE deliveries ADD COLUMN issue INTEGER'
export const HAS_UPDATED_AT_COLUMN = "SELECT 1 FROM pragma_table_info('deliveries') WHERE name = 'updated_at'"
export const ADD_UPDATED_AT_COLUMN = 'ALTER TABLE deliveries ADD COLUMN updated_at TEXT'

/** #1124: a table created before the relay captured state has no `state` column; its rows replay without one. */
export const HAS_STATE_COLUMN = "SELECT 1 FROM pragma_table_info('deliveries') WHERE name = 'state'"
export const ADD_STATE_COLUMN = 'ALTER TABLE deliveries ADD COLUMN state TEXT'

/** STL-10b: a table created before the relay captured the sender has no `sender` column; its rows replay without one. */
export const HAS_SENDER_COLUMN = "SELECT 1 FROM pragma_table_info('deliveries') WHERE name = 'sender'"
export const ADD_SENDER_COLUMN = 'ALTER TABLE deliveries ADD COLUMN sender TEXT'

/** Binds (seq): the logged deliveries a reconnecting bridge missed, oldest first. */
export const SELECT_DELIVERIES_AFTER = 'SELECT seq, id, repo, event, pr, issue, updated_at, state, sender FROM deliveries WHERE seq > ? ORDER BY seq'

/** Binds (cutoff): forgets the repos whose coverage line is older than the quiet window, so the table holds at most an hour of repos. */
export const PRUNE_UNCOVERED = 'DELETE FROM uncovered_logged WHERE logged_at <= ?'

/** Binds (repo, time): true when the row is new, so a second delivery for the same repo inside the window inserts nothing. */
export const CLAIM_UNCOVERED = 'INSERT OR IGNORE INTO uncovered_logged (repo, logged_at) VALUES (?, ?)'

export const PRUNE_DELIVERIES = 'DELETE FROM deliveries WHERE received_at < ?'

/** Binds (user id, user id, sessions to keep): deletes all but the newest rows of one user. */
export const PRUNE_SESSIONS = `DELETE FROM sessions WHERE user_id = ? AND token_hash NOT IN (
  SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
)`

/** #5124: the statement `GET /health` runs in the `health` Durable Object; it proves the object's sqlite storage answers. */
export const HEALTH_PROBE = 'SELECT 1'
