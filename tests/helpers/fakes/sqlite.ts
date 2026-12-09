// #1070: the sqlite half shared by the T3 and state fakes. Each open meets the fault: `down` cannot open the file, `rate-limited` finds it
// locked, `partial` opens a database whose writes fail (state) or that has no tables (T3 mid-migration).
import { DatabaseSync } from 'node:sqlite'
import type { DatabaseSyncOptions } from '../../../src/ports/types.js'
import type { FaultInjector } from './fault.js'

const READ_ONLY_SQL = /^\s*(create|insert|update|delete|drop|alter|replace|vacuum)\b/i

/** A database that reads and refuses every write, as one opened on a file the process may not modify. */
function readOnlyView(db: DatabaseSync): DatabaseSync {
  const refuse = (): never => {
    throw new Error('attempt to write a readonly database')
  }
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'exec') return (sql: string) => (READ_ONLY_SQL.test(sql) ? refuse() : target.exec(sql))
      if (prop === 'prepare') {
        return (sql: string) => {
          const statement = target.prepare(sql)
          if (!READ_ONLY_SQL.test(sql)) return statement
          return new Proxy(statement, { get: (s, p) => (p === 'run' ? refuse : Reflect.get(s, p).bind?.(s) ?? Reflect.get(s, p)) })
        }
      }
      const value = Reflect.get(target, prop)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

export type PartialOpen = 'readonly' | 'empty'

export function openFaultyDb(injector: FaultInjector, path: string, options: DatabaseSyncOptions | undefined, partial: PartialOpen): DatabaseSync {
  const v = injector.verdictSync()
  if (v === 'down') throw new Error('unable to open database file')
  if (v === 'rate-limited') throw new Error('database is locked')
  if (v === 'partial' && partial === 'empty') return new DatabaseSync(':memory:')
  const db = options === undefined ? new DatabaseSync(path) : new DatabaseSync(path, options)
  return v === 'partial' ? readOnlyView(db) : db
}
