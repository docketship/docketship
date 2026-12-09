// #1271: a hand thread whose question was cancelled and never resumed waits on a person, so the audit no longer counts it
// outside the invariant. The thread shape is the one `b52ab366` has: no launch record, a cancelled `user_input`, and no
// assistant message or run after it.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { auditThreadsMain } from '../../src/audit/threads-report.js'
import { tmpDir } from '../helpers/tmp.js'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

interface Shape {
  id: string
  title: string
  /** The message or run that followed the cancelled question, when the thread resumed. */
  after?: { messageAt: string } | { runAt: string }
}

let dir: string

beforeEach(() => { dir = tmpDir('audit-1271-') })
/** A T3 database holding hand threads in the shape #1271 names: one interrupted run, then a `user_input` T3 cancelled. */
function makeDb(name: string, shapes: readonly Shape[]): string {
  const path = join(dir, `${name}.sqlite`)
  const db = new DatabaseSync(path)
  db.exec(`create table orchestration_v2_projection_threads (thread_id text primary key, updated_at text, archived_at text, deleted_at text, payload_json text);
           create table orchestration_v2_projection_runs (thread_id text, ordinal integer, status text, requested_at text);
           create table orchestration_v2_projection_runtime_requests (runtime_request_id text primary key, thread_id text, node_id text, kind text, status text, created_at text, resolved_at text);
           create table orchestration_v2_projection_messages (message_id text primary key, thread_id text, role text, streaming integer, created_at text);`)
  const thread = db.prepare('insert into orchestration_v2_projection_threads values (?,?,null,null,?)')
  const run = db.prepare('insert into orchestration_v2_projection_runs values (?,?,?,?)')
  const request = db.prepare('insert into orchestration_v2_projection_runtime_requests values (?,?,?,?,?,?,?)')
  const message = db.prepare('insert into orchestration_v2_projection_messages values (?,?,?,?,?)')
  for (const shape of shapes) {
    thread.run(shape.id, '2026-10-08T05:00:00.000Z', JSON.stringify({ title: shape.title }))
    run.run(shape.id, 1, 'interrupted', '2026-10-08T04:00:00.000Z')
    request.run(`q-${shape.id}`, shape.id, `n-${shape.id}`, 'user_input', 'cancelled', '2026-10-08T04:30:00.000Z', '2026-10-08T05:00:00.000Z')
    if (shape.after !== undefined && 'messageAt' in shape.after) message.run(`m-${shape.id}`, shape.id, 'assistant', 0, shape.after.messageAt)
    if (shape.after !== undefined && 'runAt' in shape.after) run.run(shape.id, 2, 'completed', shape.after.runAt)
  }
  db.close()
  return path
}

const audit = async (t3: string) => {
  const out: string[] = []
  const err: string[] = []
  const code = await auditThreadsMain(['--threads', '--t3-db', t3, '--ledger-db', join(dir, 'no-ledger.sqlite'), '--json'], {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
  })
  const report = JSON.parse(out.join('')) as { ok: boolean; counts: Record<string, number>; verdicts: Array<{ threadId: string; klass: string; detail: string }> }
  return { code, err: err.join(''), report }
}

const cancelledNeverResumed = (): string => makeDb('never-resumed', [{ id: 'b52ab366', title: 'Song remix tool: vocal extraction and composition' }])

describe('audit --threads and a cancelled question (#1271)', () => {
  it('classifies a hand thread whose question was cancelled and never resumed as waiting on a person', async () => {
    const { code, report } = await audit(cancelledNeverResumed())
    const verdict = report.verdicts[0]
    expect(verdict).toMatchObject({ threadId: 'b52ab366', klass: 'waiting-on-person' })
    expect(verdict?.detail).toContain('question was cancelled')
    expect(report.counts.hand).toBe(0)
    expect(report.ok).toBe(true)
    expect(code).toBe(0)
  })

  it('leaves a hand thread whose cancelled question was followed by an assistant message outside', async () => {
    const { code, report } = await audit(makeDb('resumed-message', [{ id: 'resumed', title: 'Range Input for FG-18-3', after: { messageAt: '2026-10-08T05:01:00.000Z' } }]))
    expect(report.verdicts[0]).toMatchObject({ klass: 'hand' })
    expect(code).toBe(1)
  })

  it('leaves a hand thread whose cancelled question was followed by another run outside', async () => {
    const { report } = await audit(makeDb('resumed-run', [{ id: 'rerun', title: 'OpenCode auto-update fails with exit 1', after: { runAt: '2026-10-08T05:02:00.000Z' } }]))
    expect(report.verdicts[0]).toMatchObject({ klass: 'hand' })
  })
})
