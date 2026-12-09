// docketship#4221 (reqts/lessons.md § Curator, step 1): a settled thread's digest is built on the agent that holds the transcript. The script keeps the user messages after the first, each failed tool call with its
// first error line, and each `docketship:` line, capped at 6 KB. The agent answers a `digest` command from T3's fixture database; no model is called and no transcript leaves the machine. No test touches the network, `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { createT3Commands } from '../../../packages/agent/src/index.js'
import { buildThreadDigest, DIGEST_CAP_BYTES, readThreadDigest, type TranscriptEntry } from '../../../packages/agent/src/thread-digest.js'
import { createFixture, fakeClient, startAgent, T1, T2 } from './agent-fixture.js'

const user = (text: string): TranscriptEntry => ({ kind: 'message', role: 'user', text })
const assistant = (text: string): TranscriptEntry => ({ kind: 'message', role: 'assistant', text })
const tool = (name: string, failed: boolean, output: string): TranscriptEntry => ({ kind: 'tool', name, failed, output })

describe('buildThreadDigest (#4221)', () => {
  it('keeps the user messages after the first, each failed tool call with its first error line, and each docketship: line', () => {
    const digest = buildThreadDigest([
      user('Work story acme/app#7. The brief mentions <!-- docketship:questions [] --> as an example.'),
      assistant('Starting.'),
      tool('Bash', false, 'all good\n'),
      tool('Bash', true, '\n  \nError: ENOENT: no such file\n    at open (node:fs:1)\n'),
      user('no, run vitest with --maxWorkers=2'),
      assistant('Parked a question.\n<!-- docketship:questions [{"question":"Which queue?"}] -->\nMore prose.'),
      tool('Edit', true, ''),
      user('docketship:answer Redis list'),
    ])
    expect(digest.split('\n')).toEqual([
      'tool failed: Bash: Error: ENOENT: no such file',
      'user: no, run vitest with --maxWorkers=2',
      'docketship: <!-- docketship:questions [{"question":"Which queue?"}] -->',
      'tool failed: Edit: (no output)',
      'user: docketship:answer Redis list',
      'docketship: docketship:answer Redis list',
    ])
  })

  it('returns an empty string for an empty transcript, for one user message, and for a thread with nothing to learn from', () => {
    expect(buildThreadDigest([])).toBe('')
    expect(buildThreadDigest([user('the brief')])).toBe('')
    expect(buildThreadDigest([user('the brief'), assistant('done'), tool('Bash', false, 'ok')])).toBe('')
  })

  it('stays within 6 KB of UTF-8 however long the transcript is, and keeps whole lines', () => {
    const entries: TranscriptEntry[] = [user('brief')]
    for (let i = 0; i < 200; i += 1) entries.push(user(`correction ${i} ${'é'.repeat(300)}`), tool('Bash', true, `Error ${i}: ${'x'.repeat(500)}`))
    const digest = buildThreadDigest(entries)
    expect(DIGEST_CAP_BYTES).toBe(6 * 1024)
    expect(Buffer.byteLength(digest, 'utf8')).toBeLessThanOrEqual(DIGEST_CAP_BYTES)
    expect(Buffer.byteLength(digest, 'utf8')).toBeGreaterThan(DIGEST_CAP_BYTES - 1024)
    expect(digest.startsWith('user: correction 0 ')).toBe(true)
    expect(digest).not.toContain('�')
  })
})

const NOW_ITEM = (db: DatabaseSync, id: string, threadId: string, ordinal: number, type: string, status: string, at: string, payload: Record<string, unknown>): void => {
  db.prepare('INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, threadId, ordinal, type, status, at, JSON.stringify(payload))
}

const stops: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop()
})

function seed(fx: ReturnType<typeof createFixture>): void {
  fx.thread('thr-a', T2)
  fx.thread('thr-other', T2)
  fx.message('thr-a', 'user', '2026-10-09T11:00:00.000Z', 'Work story acme/app#7 (the brief)')
  fx.message('thr-a', 'assistant', '2026-10-09T11:05:00.000Z', 'On it.')
  fx.message('thr-a', 'user', '2026-10-09T11:20:00.000Z', 'use pnpm, not npm')
  fx.message('thr-other', 'user', '2026-10-09T11:21:00.000Z', 'another thread, never read')
  fx.message('thr-other', 'user', '2026-10-09T11:22:00.000Z', 'another thread, second message')
  const db = new DatabaseSync(fx.dbPath)
  NOW_ITEM(db, 'i-1', 'thr-a', 1, 'command_execution', 'completed', '2026-10-09T11:10:00.000Z', { title: 'ls', output: 'fine' })
  NOW_ITEM(db, 'i-2', 'thr-a', 2, 'command_execution', 'failed', '2026-10-09T11:15:00.000Z', { title: 'npm test', output: 'npm: command not found\nsecond line' })
  NOW_ITEM(db, 'i-3', 'thr-a', 3, 'dynamic_tool', 'failed', '2026-10-09T11:25:00.000Z', { title: 'Read file', toolName: 'Read', output: 'File does not exist.' })
  NOW_ITEM(db, 'i-4', 'thr-other', 1, 'command_execution', 'failed', '2026-10-09T11:23:00.000Z', { output: 'other thread failure' })
  db.close()
}

describe('readThreadDigest (#4221)', () => {
  it('reads one thread from T3\'s database in time order, from messages and failed tool items', () => {
    const fx = createFixture()
    stops.push(() => fx.close())
    seed(fx)
    expect(readThreadDigest(fx.dbPath, 'thr-a').split('\n')).toEqual([
      'tool failed: Bash: npm: command not found',
      'user: use pnpm, not npm',
      'tool failed: Read: File does not exist.',
    ])
    expect(readThreadDigest(fx.dbPath, 'thr-missing')).toBe('')
  })
})

describe('the agent\'s digest command (#4221)', () => {
  it('replies with the digest of a held thread, names digest in its hello, and fails not-found for a thread it does not hold', async () => {
    const fx = createFixture()
    seed(fx)
    const { client } = fakeClient()
    const commands = createT3Commands({ client, newId: () => 'id', openThread: async () => {}, environmentId: () => null, digest: (threadId) => readThreadDigest(fx.dbPath, threadId) })
    const run = await startAgent({ dbPath: fx.dbPath, client, extra: { commands } })
    stops.push(run.stop, () => fx.close())
    await run.hub.waitFor((m) => m.kind === 'snapshot')
    expect(await run.hub.waitFor((m) => m.kind === 'hello')).toMatchObject({ commandKinds: expect.arrayContaining(['digest']) })
    run.hub.send({ v: 1, kind: 'digest', requestId: 'req-d1', threadId: 'thr-a' })
    run.hub.send({ v: 1, kind: 'digest', requestId: 'req-d2', threadId: 'thr-zzz' })
    expect(await run.hub.waitFor((m) => m.kind === 'reply' && m.requestId === 'req-d1')).toMatchObject({
      ok: true,
      result: { digest: 'tool failed: Bash: npm: command not found\nuser: use pnpm, not npm\ntool failed: Read: File does not exist.' },
    })
    expect(await run.hub.waitFor((m) => m.kind === 'reply' && m.requestId === 'req-d2')).toMatchObject({ ok: false, error: { code: 'not-found' } })
  })

  it('replies invalid when this agent has no digest reader, and leaves digest out of its hello', async () => {
    const fx = createFixture()
    fx.thread('thr-a', T1)
    const { client } = fakeClient()
    const run = await startAgent({ dbPath: fx.dbPath, client })
    stops.push(run.stop, () => fx.close())
    const hello = await run.hub.waitFor((m) => m.kind === 'hello')
    expect((hello as { commandKinds?: string[] }).commandKinds ?? []).not.toContain('digest')
    run.hub.send({ v: 1, kind: 'digest', requestId: 'req-d', threadId: 'thr-a' })
    expect(await run.hub.waitFor((m) => m.kind === 'reply' && m.requestId === 'req-d')).toMatchObject({ ok: false, error: { code: 'invalid' } })
  })
})
