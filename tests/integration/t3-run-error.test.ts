import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { createT3Source } from '../../packages/agent/src/source/t3-source.js'
import { tmpDir } from '../helpers/tmp.js'
import { createT3Projection } from '../helpers/t3-projection.js'

// #817: a failed run's newest `error` item reaches RunFacts.error, so classifyEnding can read a quota failure.
const CREDIT = "This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 5854."

describe('T3 source run error', () => {
  it('reads a failed run\'s error item message into RunFacts.error', async () => {
    const dir = tmpDir('t3-run-error-')
    const dbPath = join(dir, 'statev2.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode=WAL')
    createT3Projection(db, { runId: true, turnItemRunId: true })
    const now = new Date().toISOString()
    db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?)').run('dk.t1', now, now, null, null, '{}')
    db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?)').run('run1', 'dk.t1', 'failed', 1, now)
    db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('i1', 'dk.t1', 'run1', 'n1', 'error', 1, JSON.stringify({ failure: { message: CREDIT } }), 'completed', now)
    db.close()
    const snapshot = await createT3Source({ dbPath }).snapshot()
    expect(snapshot.threads[0]?.runs[0]).toMatchObject({ status: 'failed', error: CREDIT })
  })

  it('leaves error null on a run that did not fail', async () => {
    const dir = tmpDir('t3-run-error-')
    const dbPath = join(dir, 'statev2.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode=WAL')
    createT3Projection(db, { runId: true, turnItemRunId: true })
    const now = new Date().toISOString()
    db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?)').run('dk.t2', now, now, null, null, '{}')
    db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?)').run('run2', 'dk.t2', 'completed', 1, now)
    db.close()
    const snapshot = await createT3Source({ dbPath }).snapshot()
    expect(snapshot.threads[0]?.runs[0]?.error ?? null).toBeNull()
  })
})
