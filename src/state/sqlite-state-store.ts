// reqts/shared-state-consolidation.md section 3: a `StateStore` in one sqlite file, for a bridge with no shared store URL. Every picker.db table moves
// behind the `StateStore` interfaces, so this backend and the memory backend serve the same stores. Another process on the same file sees each write; a waiting
// `readAfter` wakes at once on an append from this process and within `pollMs` on one from another process.
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { ports, type DatabaseSync } from '../ports/index.js'
import { FENCE_EPOCH_KEY, LOG_ONLY_NEW, type FencedClaim, type StateStore } from './state-store.js'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, json TEXT NOT NULL, expires_at INTEGER);
CREATE TABLE IF NOT EXISTS records (set_name TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (set_name, id));
CREATE TABLE IF NOT EXISTS log (log TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (log, seq));
`

export interface SqliteStateStoreOptions {
  /** The database file; its directory is created. `:memory:` keeps it in this process. */
  path: string
  now?: () => number
  /** Opens the file read-only (a CLI that reads another process's store): it must exist, and a write throws. */
  readOnly?: boolean
  /** How often a waiting `readAfter` re-reads the file for another process's append; default 250 ms. */
  pollMs?: number
}

export function createSqliteStateStore(opts: SqliteStateStoreOptions): StateStore {
  const now = opts.now ?? Date.now
  const pollMs = opts.pollMs ?? 250
  if (opts.path !== ':memory:' && opts.readOnly !== true) mkdirSync(dirname(opts.path), { recursive: true })
  const db: DatabaseSync = ports().state.openDb(opts.path, { timeout: 2000, ...(opts.readOnly === true ? { readOnly: true } : {}) })
  if (opts.readOnly !== true) {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL')
    db.exec(SCHEMA)
  }
  const statements = new Map<string, ReturnType<DatabaseSync['prepare']>>()
  const stmt = (sql: string) => { let cached = statements.get(sql); if (cached === undefined) { cached = db.prepare(sql); statements.set(sql, cached) } return cached }
  const traffic = { sentBytes: 0, receivedBytes: 0 }
  const waiters = new Set<() => void>()
  let closed = false

  const sent = (value: unknown): string => {
    const json = JSON.stringify(value)
    traffic.sentBytes += json.length
    return json
  }
  const received = (json: string): unknown => {
    traffic.receivedBytes += json.length
    return JSON.parse(json)
  }
  /** Runs `work` in one write transaction, so a check and the write after it see no other process's write between them. */
  const atomic = <T>(work: () => T): T => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
  /** The live row for `key`; an expired one is deleted and reads as absent. */
  const live = (key: string): { json: string; expires_at: number | null } | undefined => {
    const row = stmt('SELECT json, expires_at FROM kv WHERE key = ?').get(key) as { json: string; expires_at: number | null } | undefined
    if (row === undefined) return undefined
    if (row.expires_at !== null && row.expires_at <= now()) {
      stmt('DELETE FROM kv WHERE key = ?').run(key)
      return undefined
    }
    return row
  }
  const put = (key: string, json: string, ttlMs: number | null): void => {
    stmt('INSERT INTO kv (key, json, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, expires_at = excluded.expires_at').run(key, json, ttlMs === null ? null : now() + ttlMs)
  }
  const setIfAbsent = (key: string, value: unknown, ttlMs?: number): boolean =>
    atomic(() => {
      if (live(key) !== undefined) return false
      put(key, sent(value), ttlMs ?? null)
      return true
    })
  const isHolder = (key: string, holder: string): boolean => live(key)?.json === JSON.stringify(holder)
  const fencedClaim = (key: string, epoch: number): FencedClaim | undefined => {
    const row = live(key)
    if (row === undefined) return undefined
    const claim = JSON.parse(row.json) as Partial<FencedClaim> | null
    return claim !== null && typeof claim === 'object' && claim.epoch === epoch ? (claim as FencedClaim) : undefined
  }
  const lastSeq = (log: string): number => (stmt('SELECT MAX(seq) AS seq FROM log WHERE log = ?').get(log) as { seq: number | null }).seq ?? 0
  const after = (log: string, seq: number, count: number | undefined): Array<{ cursor: string; entry: unknown }> => {
    const rows = (count === undefined
      ? stmt('SELECT seq, json FROM log WHERE log = ? AND seq > ? ORDER BY seq').all(log, seq)
      : stmt('SELECT seq, json FROM log WHERE log = ? AND seq > ? ORDER BY seq LIMIT ?').all(log, seq, count)) as Array<{ seq: number; json: string }>
    return rows.map((row) => ({ cursor: `${row.seq}-0`, entry: received(row.json) }))
  }

  return {
    get: async (key) => {
      const row = live(key)
      return row === undefined ? undefined : received(row.json)
    },
    set: async (key, value) => put(key, sent(value), null),
    delete: async (key) => atomic(() => live(key) !== undefined && Number(stmt('DELETE FROM kv WHERE key = ?').run(key).changes) > 0),
    setIfAbsent: async (key, value, ttlMs) => setIfAbsent(key, value, ttlMs),
    claimLease: async (key, holder, ttlMs) => setIfAbsent(key, holder, ttlMs),
    renewLease: async (key, holder, ttlMs) =>
      atomic(() => {
        if (!isHolder(key, holder)) return false
        traffic.sentBytes += holder.length
        stmt('UPDATE kv SET expires_at = ? WHERE key = ?').run(now() + ttlMs, key)
        return true
      }),
    releaseLease: async (key, holder) =>
      atomic(() => {
        if (!isHolder(key, holder)) return false
        traffic.sentBytes += holder.length
        return Number(stmt('DELETE FROM kv WHERE key = ?').run(key).changes) > 0
      }),
    claimFenced: async (key, holder, ttlMs) =>
      atomic(() => {
        if (live(key) !== undefined) return null
        const counter = live(FENCE_EPOCH_KEY)
        const epoch = (counter === undefined ? 0 : Number(JSON.parse(counter.json))) + 1
        put(FENCE_EPOCH_KEY, JSON.stringify(epoch), null)
        put(key, sent({ holder, epoch, at: now() } satisfies FencedClaim), ttlMs)
        return epoch
      }),
    writeFenced: async (key, epoch, state, ttlMs) =>
      atomic(() => {
        const claim = fencedClaim(key, epoch)
        if (claim === undefined) return false
        put(key, sent({ holder: claim.holder, epoch, ...(claim.at === undefined ? {} : { at: claim.at }), state } satisfies FencedClaim), ttlMs)
        return true
      }),
    releaseFenced: async (key, epoch) =>
      atomic(() => {
        if (fencedClaim(key, epoch) === undefined) return false
        traffic.sentBytes += String(epoch).length
        return Number(stmt('DELETE FROM kv WHERE key = ?').run(key).changes) > 0
      }),
    putRecords: async (set, records) => {
      const ids = Object.keys(records)
      if (ids.length === 0) return
      atomic(() => {
        const statement = stmt('INSERT INTO records (set_name, id, json) VALUES (?, ?, ?) ON CONFLICT(set_name, id) DO UPDATE SET json = excluded.json')
        for (const id of ids) statement.run(set, id, sent(records[id]))
      })
    },
    deleteRecords: async (set, ids) =>
      atomic(() => {
        const statement = stmt('DELETE FROM records WHERE set_name = ? AND id = ?')
        return ids.reduce((removed, id) => removed + Number(statement.run(set, id).changes), 0)
      }),
    getRecords: async (set, ids) => {
      const statement = stmt('SELECT json FROM records WHERE set_name = ? AND id = ?')
      const out: Record<string, unknown> = {}
      for (const id of ids) {
        const row = statement.get(set, id) as { json: string } | undefined
        if (row !== undefined) out[id] = received(row.json)
      }
      return out
    },
    // The id comes back as a blob: Node 22's `node:sqlite` cuts a TEXT column at its first NUL byte, and a rowlog-automation-last id is `<subject>\0<kind>`.
    getAllRecords: async (set) =>
      Object.fromEntries(
        (stmt('SELECT CAST(id AS BLOB) AS id, json FROM records WHERE set_name = ?').all(set) as Array<{ id: Uint8Array; json: string }>).map((row) => [
          new TextDecoder().decode(row.id),
          received(row.json)
        ])
      ),
    append: async (log, entry, maxLen) => {
      const seq = atomic(() => {
        const next = lastSeq(log) + 1
        stmt('INSERT INTO log (log, seq, json) VALUES (?, ?, ?)').run(log, next, sent(entry))
        if (maxLen !== undefined) stmt('DELETE FROM log WHERE log = ? AND seq <= ?').run(log, next - maxLen)
        return next
      })
      for (const wake of [...waiters]) wake()
      return `${seq}-0`
    },
    readAfter: async (log, cursor, readOpts = {}) => {
      const seq = cursor === LOG_ONLY_NEW ? lastSeq(log) : Number.parseInt(cursor, 10)
      const ready = after(log, seq, readOpts.count)
      if (ready.length > 0 || readOpts.waitMs === undefined || closed) return ready
      return new Promise((resolve) => {
        const finish = (): void => {
          clearTimeout(timer)
          clearInterval(poll)
          waiters.delete(check)
          resolve(closed ? [] : after(log, seq, readOpts.count))
        }
        const check = (): void => {
          if (closed || lastSeq(log) > seq) finish()
        }
        const timer = setTimeout(finish, readOpts.waitMs)
        const poll = setInterval(check, pollMs)
        waiters.add(check)
      })
    },
    lastCursor: async (log) => {
      const seq = lastSeq(log)
      return seq === 0 ? null : `${seq}-0`
    },
    firstCursor: async (log) => {
      const seq = (stmt('SELECT MIN(seq) AS seq FROM log WHERE log = ?').get(log) as { seq: number | null }).seq
      return seq === null ? null : `${seq}-0`
    },
    inventory: async () => ({
      keys: (stmt('SELECT key, expires_at FROM kv WHERE expires_at IS NULL OR expires_at > ?').all(now()) as Array<{ key: string; expires_at: number | null }>).map((row) => ({ key: row.key, ttlMs: row.expires_at === null ? null : row.expires_at - now() })),
      sets: (stmt('SELECT DISTINCT set_name FROM records').all() as Array<{ set_name: string }>).map((row) => row.set_name),
      logs: (stmt('SELECT DISTINCT log FROM log').all() as Array<{ log: string }>).map((row) => row.log),
    }),
    close: async () => {
      if (closed) return
      closed = true
      for (const wake of [...waiters]) wake()
      db.close()
    },
    traffic: () => ({ ...traffic }),
  }
}
