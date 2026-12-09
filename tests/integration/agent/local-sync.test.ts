// #2072: the agent's two local sync sources. The registry's GitHub repos come from the machine's registry; the ledger comes from picker.db opened read-only.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createLedgerReader, registryRepos } from '../../../packages/agent/src/index.js'
import { createLedger } from '../../../src/launch/ledger.js'
import { openSnapshotStore } from '../../../src/producer/runtime/storage.js'
import { tmpDir } from '../../helpers/tmp.js'

const sha = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')

describe('registryRepos', () => {
  it('lists the GitHub repos of the registry projects in the registry spelling, and skips a project with another tracker', () => {
    const projects = [
      { name: 'app', dir: '/a', tracker: 'github Acme/App' },
      { name: 'local', dir: '/b', tracker: 'local' },
      { name: 'none', dir: '/c' },
      { name: 'thing', dir: '/d', tracker: 'github beta/Thing' },
    ]
    expect(registryRepos(projects)).toEqual(['Acme/App', 'beta/Thing'])
  })
})

describe('createLedgerReader', () => {
  it('reads the launches of picker.db and changes nothing in the file', () => {
    const dir = tmpDir('local-sync-')
    const dbPath = join(dir, 'picker.db')
    const db = openSnapshotStore(dbPath)
    createLedger(db).insertLaunch({ threadId: 'thr-1', subjectKey: 'story:acme/app#7', kind: 'start', commandId: 'cmd-1', branch: 'story/7', args: null, at: '2026-11-05T10:00:00.000Z' })
    db.close()
    const before = sha(dbPath)
    const warnings: string[] = []
    const report = createLedgerReader({ dbPath, warn: (m) => warnings.push(m) })()
    expect(report?.launches?.map((l) => [l.threadId, l.subjectKey, l.kind])).toEqual([['thr-1', 'story:acme/app#7', 'start']])
    expect(report).toMatchObject({ adopted: {}, snoozes: [], automation: [] })
    expect(sha(dbPath)).toBe(before)
    expect(warnings).toEqual([])
  })

  it('reports nothing and warns when picker.db cannot be opened', () => {
    const warnings: string[] = []
    expect(createLedgerReader({ dbPath: join(tmpDir('local-sync-'), 'absent.db'), warn: (m) => warnings.push(m) })()).toBeUndefined()
    expect(warnings).toHaveLength(1)
  })
})
