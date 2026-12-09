// docketship#4191: the open-threads report asks the hub for each subject's newest core row in one request, not for every core entry ever written.
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readLedgerState } from '../../src/audit/threads-report.js'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'audit-4191-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function makeLedger(): string {
  const path = join(dir, 'picker.db')
  const db = new DatabaseSync(path)
  db.exec(`create table launch (thread_id text, subject_key text);
           create table automation (thread_id text not null, rule text not null, "key" text, value text, at text not null, command_id text not null, message_id text, status text not null default 'sent', attempts integer not null default 0, attempted_at text);`)
  db.prepare('insert into launch values (?, ?)').run('t1', 'story:o/r#1')
  db.close()
  return path
}

describe('readLedgerState through the hub (#4191)', () => {
  it('builds each subject\'s newest core row from one request for the latest entry per subject', async () => {
    const urls: string[] = []
    const fetch = (async (url: string | URL | Request) => {
      urls.push(String(url))
      const transition = { id: 1, at: '2026-11-25T09:00:00.000Z', kind: 'transition', layer: 'core', entry: { before: null, after: { section: 'active', need: null, label: 'Working', work: 'build' } } }
      return new Response(JSON.stringify({ entries: [{ subject: 'o/r#1', entry: transition }] }), { status: 200 })
    }) as typeof globalThis.fetch
    const state = await readLedgerState(makeLedger(), { hub: { url: 'http://hub.test', token: 'tok' }, fetch })
    expect(urls).toHaveLength(1)
    const url = new URL(urls[0]!)
    expect(url.origin + url.pathname).toBe('http://hub.test/api/row-log')
    expect(Object.fromEntries(url.searchParams)).toEqual({ layers: 'core', latest: '1' })
    expect(state.rowOf('story:o/r#1')).toEqual({ section: 'active', need: null, label: 'Working', work: 'build', at: '2026-11-25T09:00:00.000Z' })
  })
})
