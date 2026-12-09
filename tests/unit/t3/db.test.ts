// #1411: src/t3/db.ts owns T3's database path, how the database opens, and every `orchestration_v2_projection_*` query.
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ports } from '../../../src/ports/index.js'
import { defaultT3DbPath, withT3Db } from '../../../src/t3/db.js'
import { tmpDir } from '../../helpers/tmp.js'

function withEnv<T>(value: string | undefined, fn: () => T): T {
  const prior = process.env.T3_STATE_DB
  if (value === undefined) delete process.env.T3_STATE_DB
  else process.env.T3_STATE_DB = value
  try {
    return fn()
  } finally {
    if (prior === undefined) delete process.env.T3_STATE_DB
    else process.env.T3_STATE_DB = prior
  }
}

describe('defaultT3DbPath', () => {
  it('is statev2.sqlite in the T3 userdata directory', () => {
    expect(withEnv(undefined, defaultT3DbPath)).toBe(join(ports().env.home(), '.t3', 'userdata', 'statev2.sqlite'))
  })

  it('honors T3_STATE_DB', () => {
    expect(withEnv('/tmp/other/statev2.sqlite', defaultT3DbPath)).toBe('/tmp/other/statev2.sqlite')
  })
})

describe('withT3Db', () => {
  function database(): string {
    const dbPath = join(tmpDir('t3-db-'), 'statev2.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE t (n INTEGER)')
    db.exec('INSERT INTO t VALUES (7)')
    db.close()
    return dbPath
  }

  it('returns what fn returns and closes the handle', () => {
    let handle: DatabaseSync | undefined
    const value = withT3Db(database(), (db) => {
      handle = db
      return db.prepare('SELECT n FROM t').get()
    })
    expect(value).toEqual({ n: 7 })
    expect(() => handle!.prepare('SELECT n FROM t')).toThrow()
  })

  it('closes the handle when fn throws, and rethrows', () => {
    let handle: DatabaseSync | undefined
    expect(() => withT3Db(database(), (db) => {
      handle = db
      throw new Error('boom')
    })).toThrow('boom')
    expect(() => handle!.prepare('SELECT n FROM t')).toThrow()
  })

  it('opens the database read-only', () => {
    expect(() => withT3Db(database(), (db) => db.exec('INSERT INTO t VALUES (8)'))).toThrow()
  })

  it('throws when the database file is missing', () => {
    expect(() => withT3Db(join(tmpDir('t3-db-'), 'absent.sqlite'), () => 1)).toThrow()
  })
})
