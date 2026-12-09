import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { ports } from '../../src/ports/index.js'
import { readLiveWorktreePaths, readThreadWorktreePaths, t3WorktreeRoots } from '../../src/cli/commands/worktree-cleanup-cli.js'
import { realTmpDir } from '../helpers/tmp.js'
import { createThreadsTable } from '../helpers/t3-projection.js'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

let tmp: string
let dbPath: string

beforeEach(() => {
  tmp = realTmpDir('worktree-cleanup-db-')
  dbPath = join(tmp, 'statev2.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode=WAL')
  createThreadsTable(db, 'worktree-liveness')
  const insert = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?)')
  insert.run('live', null, null, JSON.stringify({ worktreePath: '/w/live' }))
  insert.run('settled', null, null, JSON.stringify({ worktreePath: '/w/settled', settledAt: '2026-10-01T00:00:00Z' }))
  insert.run('archived', '2026-10-01T00:00:00Z', null, JSON.stringify({ worktreePath: '/w/archived' }))
  insert.run('deleted', null, '2026-10-01T00:00:00Z', JSON.stringify({ worktreePath: '/w/deleted' }))
  insert.run('no-worktree', null, null, JSON.stringify({}))
  db.close()
})

describe('readLiveWorktreePaths', () => {
  it('returns the worktree of each thread that is neither settled, archived, nor deleted', () => {
    expect(readLiveWorktreePaths(dbPath)).toEqual(['/w/live'])
  })

  it('throws when the state db is missing, so a cleanup cannot run without knowing which threads are live', () => {
    expect(() => readLiveWorktreePaths(join(tmp, 'absent.sqlite'))).toThrow()
  })
})

describe('readThreadWorktreePaths', () => {
  it('reads every worktree a non-deleted thread names, settled or not, and nothing for a missing db', () => {
    expect(readThreadWorktreePaths(dbPath)).toEqual(['/w/live', '/w/settled', '/w/archived'])
    expect(readThreadWorktreePaths(join(tmp, 'absent.sqlite'))).toEqual([])
  })
})

describe('t3WorktreeRoots', () => {
  // docketship#1115: the sweep must reach T3's thread worktrees, which carry the bulk of a repo's checkouts.
  it("names T3's conventional root and the parent of every thread worktree", () => {
    const project = '/Users/owner/Sites/acme/prediction'
    const roots = t3WorktreeRoots(project, dbPath)

    expect(roots).toContain(join(ports().env.home(), '.t3', 'worktrees', basename(project)))
    expect(roots).toContain(dirname('/w/live'))
  })

  it("falls back to T3's conventional root when the state db cannot be read", () => {
    const roots = t3WorktreeRoots('/Users/owner/Sites/acme/prediction', join(tmp, 'absent.sqlite'))

    expect(roots).toEqual([join(ports().env.home(), '.t3', 'worktrees', 'prediction')])
  })
})
