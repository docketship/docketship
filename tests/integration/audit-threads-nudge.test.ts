// #1354: `audit --threads` reads a hand thread's nudge deadline from the ledger's `automation` table and the T3 message times,
// the same inputs the bridge's settle rule reads. The fixtures are a T3 database and a picker.db with one hand thread each.
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { auditThreadsMain } from '../../src/audit/threads-report.js'
import { writeRowLogState } from '../helpers/row-log-state.js'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

const NOW = new Date('2026-10-31T04:12:00.000Z')
let dir: string

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'audit-1354-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** One hand thread whose newest assistant message, and run, ended at 02:00. */
function makeT3(): string {
  const path = join(dir, 't3.sqlite')
  const db = new DatabaseSync(path)
  db.exec(`create table orchestration_v2_projection_threads (thread_id text primary key, updated_at text, archived_at text, deleted_at text, payload_json text);
           create table orchestration_v2_projection_runs (thread_id text, ordinal integer, status text, requested_at text);
           create table orchestration_v2_projection_runtime_requests (runtime_request_id text primary key, thread_id text, node_id text, kind text, status text, created_at text, resolved_at text);
           create table orchestration_v2_projection_messages (message_id text primary key, thread_id text, role text, streaming integer, created_at text, payload_json text);`)
  db.prepare('insert into orchestration_v2_projection_threads values (?,?,null,null,?)').run('h', '2026-10-31T02:00:00.000Z', JSON.stringify({ title: 'a hand thread' }))
  db.prepare('insert into orchestration_v2_projection_runs values (?,?,?,?)').run('h', 1, 'completed', '2026-10-31T01:00:00.000Z')
  db.prepare('insert into orchestration_v2_projection_messages values (?,?,?,?,?,?)').run('m1', 'h', 'assistant', 0, '2026-10-31T02:00:00.000Z', JSON.stringify({ text: 'Opened it.\n\nWAITING ON JAMES: merge (Claude cannot approve)' }))
  db.close()
  return path
}

async function makeLedger(nudgeAt: string | null): Promise<string> {
  const path = join(dir, 'picker.db')
  const db = new DatabaseSync(path)
  db.exec(`create table launch (thread_id text, subject_key text);
           create table automation (thread_id text not null, rule text not null, "key" text, value text, at text not null, command_id text not null, message_id text, status text not null default 'sent', attempts integer not null default 1, attempted_at text, payload_json text);`)
  if (nudgeAt !== null) db.prepare(`insert into automation (thread_id, rule, at, command_id, status, attempted_at) values ('h', 'nudge', ?, 'c1', 'sent', ?)`).run(nudgeAt, nudgeAt)
  db.close()
  await writeRowLogState(dir)
  return path
}

const audit = async (nudgeAt: string | null) => {
  const out: string[] = []
  const code = await auditThreadsMain(['--threads', '--t3-db', makeT3(), '--ledger-db', await makeLedger(nudgeAt), '--json'], { out: (t) => out.push(t), err: () => undefined, now: NOW, rowLogIo: { env: {}, configPath: '/nonexistent/config.json' } })
  return { code, report: JSON.parse(out.join('')) as { ok: boolean; counts: Record<string, number> } }
}

describe('audit --threads and a nudged hand thread (#1354)', () => {
  it('counts a hand thread working while its nudge deadline is 40 minutes ahead', async () => {
    const { code, report } = await audit('2026-10-31T02:52:00.000Z')
    expect(report.counts).toMatchObject({ working: 1, hand: 0 })
    expect(code).toBe(0)
  })

  it('counts the same hand thread under hand once the nudge deadline passed, and ok is false', async () => {
    const { code, report } = await audit('2026-10-31T01:50:00.000Z')
    expect(report.counts).toMatchObject({ working: 0, hand: 1 })
    expect(report.ok).toBe(false)
    expect(code).toBe(1)
  })

  it('counts a hand thread with no nudge under hand when its activity is past the idle window', async () => {
    const { report } = await audit(null)
    expect(report.counts).toMatchObject({ working: 0, hand: 1 })
  })
})

// #1653: a row-bound thread whose row reads running while its newest run is completed, with a nudge the bridge sent.
async function makeRowBoundLedger(nudgeAt: string): Promise<string> {
  const path = join(dir, 'picker-row.db')
  const db = new DatabaseSync(path)
  db.exec(`create table launch (thread_id text, subject_key text);
           create table automation (thread_id text not null, rule text not null, "key" text, value text, at text not null, command_id text not null, message_id text, status text not null default 'sent', attempts integer not null default 1, attempted_at text, payload_json text);`)
  db.prepare(`insert into launch values ('h', 'story:o/r#1')`).run()
  db.prepare(`insert into automation (thread_id, rule, at, command_id, status, attempted_at) values ('h', 'nudge', ?, 'c1', 'sent', ?)`).run(nudgeAt, nudgeAt)
  db.close()
  await writeRowLogState(dir, [{ subject: 'o/r#1', layer: 'core', kind: 'transition', at: '2026-10-31T02:01:00.000Z', entry: { after: { section: 'running', need: null, label: 'Ended, nudging (work ended)', work: 'ended' } } }])
  return path
}

describe('audit --threads and a nudged row-bound thread (#1653)', () => {
  const auditRow = async (nudgeAt: string) => {
    const out: string[] = []
    const code = await auditThreadsMain(['--threads', '--t3-db', makeT3(), '--ledger-db', await makeRowBoundLedger(nudgeAt), '--json'], { out: (t) => out.push(t), err: () => undefined, now: NOW, rowLogIo: { env: {}, configPath: '/nonexistent/config.json' } })
    return { code, report: JSON.parse(out.join('')) as { ok: boolean; counts: Record<string, number>; verdicts: Array<{ klass: string; silent: boolean }> } }
  }

  it('counts the thread working and not silent while its nudge deadline is 40 minutes ahead', async () => {
    const { code, report } = await auditRow('2026-10-31T02:52:00.000Z')
    expect(report.verdicts[0]).toMatchObject({ klass: 'working' })
    expect(report.counts).toMatchObject({ working: 1, inconsistent: 0 })
    expect(code).toBe(0)
  })

  it('counts the same thread inconsistent once the nudge deadline passed, and exits 1', async () => {
    const { code, report } = await auditRow('2026-10-31T01:50:00.000Z')
    expect(report.verdicts[0]).toMatchObject({ klass: 'inconsistent' })
    expect(report.ok).toBe(false)
    expect(code).toBe(1)
  })
})
