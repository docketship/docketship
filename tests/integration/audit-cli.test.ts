import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { runAudit } from '../../src/cli/commands/audit-cli.js'
import { checksOf } from '../../src/audit/github-source.js'
import { readLedgerFailures } from '../../src/audit/ledger-source.js'
import { readRepoThreads, storyOfThreadId } from '../../src/audit/t3-source.js'
import type { AuditData } from '../../src/audit/measures.js'
import { parseArgs } from '../../src/cli.js'
import { DEFAULT_REPO_POLICY } from '../../src/core/model.js'
import { writeRowLogState, type SeedEntry } from '../helpers/row-log-state.js'
import { tmpDir } from '../helpers/tmp.js'

// docketship#824: `docketship audit <repo> --since <date> --until <date>` prints the stop measures of one repo for a window.

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

let dir: string
beforeEach(() => { dir = tmpDir('audit-cli-') })
const empty: AuditData = { threads: [], ledger: [], prs: [], issues: [], policy: DEFAULT_REPO_POLICY }
const capture = () => {
  const out: string[] = []
  const err: string[] = []
  return { out, err, io: { out: (t: string) => out.push(t), err: (t: string) => err.push(t) } }
}

describe('docketship audit', () => {
  it('parses `audit` as a command', () => {
    expect(parseArgs(['audit', 'o/r', '--since', '2026-10-23'])).toEqual({ command: 'audit', args: ['o/r', '--since', '2026-10-23'] })
  })

  it('prints the table for the repo and the window, loading data for exactly that window', async () => {
    const { out, io } = capture()
    const seen: unknown[] = []
    const code = await runAudit(['Example-Org/example-app', '--since', '2026-10-23', '--until', '2026-10-25'], { ...io, load: async (repo, window) => { seen.push([repo, window]); return empty } })
    expect(code).toBe(0)
    expect(seen).toEqual([['Example-Org/example-app', { since: '2026-10-23T00:00:00.000Z', until: '2026-10-25T00:00:00.000Z' }]])
    const text = out.join('')
    expect(text).toContain('Example-Org/example-app  2026-10-23 to 2026-10-25')
    expect(text).toContain('green, unheld PRs open past the auto-merge window')
    expect(text).not.toContain('over')
  })

  it('exits 1 with usage when the repo or --since is missing', async () => {
    for (const argv of [[], ['o/r'], ['o/r', '--since', 'yesterday']]) {
      const { err, io } = capture()
      expect(await runAudit(argv, { ...io, load: async () => empty })).toBe(1)
      expect(err.join('')).toContain('usage: docketship audit')
    }
  })
})

describe('T3 reader', () => {
  const id = (repo: string, n: number) => `dk.${Buffer.from(`story:${repo}#${n}`).toString('base64').replace(/=+$/, '')}.u-${n}`

  function makeDb(): string {
    const path = join(dir, 'statev2.sqlite')
    const db = new DatabaseSync(path)
    db.exec('PRAGMA journal_mode=WAL')
    db.exec(`create table orchestration_v2_projection_threads (thread_id text, title text, created_at text, updated_at text, project_id text, payload_json text, deleted_at text);
             create table orchestration_v2_projection_turn_items (thread_id text, ordinal integer, type text, status text, updated_at text, payload_json text);`)
    const thread = db.prepare('insert into orchestration_v2_projection_threads values (?,?,?,?,?,?,null)')
    const item = db.prepare('insert into orchestration_v2_projection_turn_items values (?,?,?,?,?,?)')
    thread.run(id('o/r', 1), 't', '2026-10-24T01:00:00.000Z', '2026-10-24T02:00:00.000Z', 'p', '{"lineage":{}}')
    thread.run(id('o/other', 2), 't', '2026-10-24T01:00:00.000Z', '2026-10-24T02:00:00.000Z', 'p', '{"lineage":{}}')
    thread.run(id('o/r', 3), 't', '2026-10-24T01:00:00.000Z', '2026-10-24T02:00:00.000Z', 'p', '{"lineage":{"relationshipToParent":"subagent"}}')
    thread.run('plain-thread', 't', '2026-10-24T01:00:00.000Z', '2026-10-24T02:00:00.000Z', 'p', '{"lineage":{}}')
    item.run(id('o/r', 1), 1, 'user_message', null, '2026-10-24T01:00:01.000Z', '{"text":"Work story"}')
    item.run(id('o/r', 1), 2, 'error', 'failed', '2026-10-24T01:00:05.000Z', '{"failure":{"message":"more credits"}}')
    item.run(id('o/r', 1), 3, 'tool_call', null, '2026-10-24T01:00:06.000Z', '{}')
    return path
  }

  it('reads one repo\'s top-level story threads with their message, question and error items', () => {
    const threads = readRepoThreads('O/R', { since: '2026-10-23T00:00:00.000Z', until: '2026-10-25T00:00:00.000Z' }, makeDb())
    expect(threads.map((t) => [t.story, t.items.map((i) => i.type)])).toEqual([[1, ['user_message', 'error']]])
  })

  it('reads the story out of a thread id', () => {
    expect(storyOfThreadId(id('o/r', 7))).toEqual({ repo: 'o/r', number: 7 })
    expect(storyOfThreadId('plain-thread')).toBeNull()
  })
})

describe('ledger reader', () => {
  it('returns failed attempts for the repo inside the window', async () => {
    const stateDir = join(dir, 'ledger-reader')
    mkdirSync(stateDir)
    const entry = (subject: string, at: string, outcome: string): SeedEntry => ({ subject, layer: 'automation', kind: 'attempt', at, entry: { rule: 'stop-wakes', outcome } })
    await writeRowLogState(stateDir, [
      entry('o/r#5', '2026-10-24T01:00:00.000Z', 'failed'),
      entry('o/r#5', '2026-10-24T01:00:00.000Z', 'ok'),
      entry('o/rx#5', '2026-10-24T01:00:00.000Z', 'failed'),
      entry('o/r#5', '2026-10-01T01:00:00.000Z', 'failed'),
    ])
    const window = { since: '2026-10-23T00:00:00.000Z', until: '2026-10-25T00:00:00.000Z' }
    expect(await readLedgerFailures('o/r', window, join(stateDir, 'picker.db'), { env: {}, configPath: '/nonexistent/config.json' })).toEqual([{ rule: 'stop-wakes', subject: 'o/r#5', at: '2026-10-24T01:00:00.000Z' }])
  })
})

describe('check rollup', () => {
  it('names the failing checks and reads pending and none', () => {
    expect(checksOf([{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'hygiene', status: 'COMPLETED', conclusion: 'FAILURE' }])).toEqual({ checks: 'failure', failing: ['hygiene'] })
    expect(checksOf([{ name: 'test', status: 'IN_PROGRESS' }])).toEqual({ checks: 'pending', failing: [] })
    expect(checksOf([{ name: 'test', status: 'COMPLETED', conclusion: 'STALE' }])).toEqual({ checks: 'failure', failing: ['test'] })
    expect(checksOf([{ context: 'ci', state: 'ERROR' }])).toEqual({ checks: 'failure', failing: ['ci'] })
    expect(checksOf([])).toEqual({ checks: 'none', failing: [] })
    expect(checksOf([{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }])).toEqual({ checks: 'success', failing: [] })
  })
})
