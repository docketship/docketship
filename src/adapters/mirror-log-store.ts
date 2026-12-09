// docketship#5591: `MirrorLogStore` (src/ports/mirror-log-store.ts) over the hub store's connection. `hub-store.ts` passes its prepared-statement cache and its own-transaction writer.
import type { StatementSync } from 'node:sqlite'
import type { MirrorLogStore } from '../ports/mirror-log-store.ts'

interface MirrorLogSql {
  sql(text: string): StatementSync
  /** Runs `work` in one write transaction of the hub store. */
  write<T>(work: () => T): T
}

export function createMirrorLogStore({ sql, write }: MirrorLogSql): MirrorLogStore {
  return {
    meta(repo) {
      const row = sql('SELECT data FROM mirror_meta WHERE repo = ?').get(repo.toLowerCase())
      return row === undefined ? undefined : (JSON.parse(String(row.data)) as unknown)
    },
    putMeta(repo, meta) {
      const data = JSON.stringify(meta)
      write(() => void sql('INSERT INTO mirror_meta (repo, data) VALUES (?, ?) ON CONFLICT(repo) DO UPDATE SET data = excluded.data').run(repo.toLowerCase(), data))
    },
    appendChange(change, maxLen) {
      const data = JSON.stringify(change)
      return write(() => {
        const cursor = Number(sql('INSERT INTO mirror_changes (data) VALUES (?) RETURNING cursor').get(data)?.cursor)
        sql('DELETE FROM mirror_changes WHERE cursor <= ?').run(cursor - maxLen)
        return cursor
      })
    },
    changesAfter(cursor, count) {
      const rows = count === undefined ? sql('SELECT cursor, data FROM mirror_changes WHERE cursor > ? ORDER BY cursor').all(cursor) : sql('SELECT cursor, data FROM mirror_changes WHERE cursor > ? ORDER BY cursor LIMIT ?').all(cursor, count)
      return rows.map((row) => ({ cursor: Number(row.cursor), change: JSON.parse(String(row.data)) as unknown }))
    },
  }
}
