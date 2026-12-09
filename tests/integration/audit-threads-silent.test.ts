// #1307: `audit --threads --json` counts open threads whose last assistant message parses to a silent ending. The fixture is
// a T3 database holding hand threads, each with a completed run and one assistant message.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { auditThreadsMain } from '../../src/audit/threads-report.js'
import { tmpDir } from '../helpers/tmp.js'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

let dir: string

beforeEach(() => { dir = tmpDir('audit-1307-') })
function makeDb(name: string, threads: ReadonlyArray<{ id: string; text: string; streaming?: boolean }>): string {
  const path = join(dir, `${name}.sqlite`)
  const db = new DatabaseSync(path)
  db.exec(`create table orchestration_v2_projection_threads (thread_id text primary key, updated_at text, archived_at text, deleted_at text, payload_json text);
           create table orchestration_v2_projection_runs (thread_id text, ordinal integer, status text, requested_at text);
           create table orchestration_v2_projection_runtime_requests (runtime_request_id text primary key, thread_id text, node_id text, kind text, status text, created_at text, resolved_at text);
           create table orchestration_v2_projection_messages (message_id text primary key, thread_id text, role text, streaming integer, created_at text, payload_json text);`)
  for (const t of threads) {
    db.prepare('insert into orchestration_v2_projection_threads values (?,?,null,null,?)').run(t.id, '2026-10-31T05:00:00.000Z', JSON.stringify({ title: `thread ${t.id}` }))
    db.prepare('insert into orchestration_v2_projection_runs values (?,?,?,?)').run(t.id, 1, 'completed', '2026-10-31T04:00:00.000Z')
    db.prepare('insert into orchestration_v2_projection_messages values (?,?,?,?,?,?)').run(`m-${t.id}`, t.id, 'assistant', t.streaming === true ? 1 : 0, '2026-10-31T04:30:00.000Z', JSON.stringify({ text: t.text }))
  }
  db.close()
  return path
}

const audit = async (t3: string) => {
  const out: string[] = []
  const code = await auditThreadsMain(['--threads', '--t3-db', t3, '--ledger-db', join(dir, 'no-ledger.sqlite'), '--json'], { out: (t) => out.push(t), err: () => undefined })
  const report = JSON.parse(out.join('')) as { ok: boolean; counts: Record<string, number> }
  return { code, report }
}

describe('audit --threads and silent endings (#1307)', () => {
  it('counts an open thread whose last message is prose under silent, and ok is false', async () => {
    const { code, report } = await audit(makeDb('silent', [{ id: 'a', text: 'Updated the defaults.' }, { id: 'b', text: 'Opened it.\n\nWAITING ON JAMES: merge (Claude cannot approve)' }]))
    expect(report.counts.silent).toBe(1)
    expect(report.ok).toBe(false)
    expect(code).toBe(1)
  })

  it('prints a number for silent when every ending is typed', async () => {
    const { report } = await audit(makeDb('typed', [{ id: 'a', text: 'Opened it.\n\nWAITING ON JAMES: merge (Claude cannot approve)' }]))
    expect(report.counts.silent).toBe(0)
  })

  it('reads only a finished assistant message', async () => {
    const { report } = await audit(makeDb('streaming', [{ id: 'a', text: 'half a sentence', streaming: true }]))
    expect(report.counts.silent).toBe(0)
  })
})
