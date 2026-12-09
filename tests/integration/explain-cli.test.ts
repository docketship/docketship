// #1014: `docketship explain <subject>` prints one row's story from the records the bridge keeps.
import { createHash, generateKeyPairSync } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { threadIdFor } from '../../src/core/work.js'
import { explainMain, type ExplainIo } from '../../src/cli/commands/explain-cli.js'
import { ROW_LOG_SUBJECT_SET } from '../../packages/hub/src/rows/shared-row-log.js'
import { createSqliteStateStore } from '../../src/state/sqlite-state-store.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'
import { renameStateStore } from '../../src/state/repo-rename.js'
import { ACCESS_TOKEN, closeFakeServers, relay, remoteT3 } from '../helpers/t3-connect-fake.js'
import { tmpDir } from '../helpers/tmp.js'

/** A bridge's records in a temp directory: picker.db (launches, automation) and, beside it, the `state.db` its row log is in (#2132). */
async function ledgerWith(rows: {
  transitions?: Array<{ at: string; after: Record<string, unknown>; before?: Record<string, unknown> | null; window?: { since: string | null; until: string }; cause?: Array<{ kind: string; ref: string; at: string; detail?: string }> }>
  attempts?: Array<{ at: string; entry: Record<string, unknown> }>
  launches?: Array<{ threadId: string; kind: string; branch?: string | null }>
  automation?: Array<{ threadId: string; rule: string; status: string; key?: string | null; at: string }>
  /** Entries for another subject, as `[subject, layer, kind, at, entry]`. */
  entries?: Array<[string, 'core' | 'action' | 'automation', 'transition' | 'attempt', string, Record<string, unknown>]>
}): Promise<string> {
  const dir = tmpDir('explain-')
  const path = join(dir, 'picker.db')
  const db = new DatabaseSync(path)
  db.exec(`
    create table launch (thread_id text primary key, subject_key text not null, kind text not null, branch text, created_at text not null);
    create table automation (thread_id text not null, rule text not null, key text, value text, at text not null, command_id text not null default 'c', status text not null default 'sent');
  `)
  const subject = 'Example-Org/example-app#1234'
  for (const l of rows.launches ?? []) {
    db.prepare('insert into launch (thread_id, subject_key, kind, branch, created_at) values (?, ?, ?, ?, ?)').run(l.threadId, 'story:' + subject, l.kind, l.branch ?? null, '2026-10-28T16:00:00.000Z')
  }
  for (const a of rows.automation ?? []) {
    db.prepare('insert into automation (thread_id, rule, key, value, at, status) values (?, ?, ?, null, ?, ?)').run(a.threadId, a.rule, a.key ?? null, a.at, a.status)
  }
  db.close()
  const state = createSqliteStateStore({ path: join(dir, 'state.db') })
  await writeEntries(state, [
    ...(rows.transitions ?? []).map((t): [string, 'core', 'transition', string, Record<string, unknown>] => [subject, 'core', 'transition', t.at, { before: t.before ?? null, after: t.after, ...(t.window === undefined ? {} : { window: t.window }), ...(t.cause === undefined ? {} : { cause: t.cause }) }]),
    ...(rows.attempts ?? []).map((a): [string, 'automation', 'attempt', string, Record<string, unknown>] => [subject, 'automation', 'attempt', a.at, a.entry]),
    ...(rows.entries ?? []),
  ])
  await state.close()
  return path
}

/** Appends row log entries the way the bridge does: one stream per subject and layer (packages/hub/src/rows/shared-row-log.ts). */
async function writeEntries(store: ReturnType<typeof createSqliteStateStore>, entries: Array<[string, string, string, string, Record<string, unknown>]>): Promise<void> {
  for (const [subject, layer, kind, at, entry] of entries) await store.append(`rowlog:${layer}:${subject}`, { at, kind, layer, entry })
}

function run(argv: string[], remoteShells: ExplainIo['remoteShells'] = async () => []) {
  const out: string[] = []
  const err: string[] = []
  return explainMain(argv, { out: (t) => out.push(t), err: (t) => err.push(t), buildId: async () => 'abc1234', developHead: () => 'def5678', remoteShells, env: {}, configPath: '/nonexistent/config.json' }).then((code) => ({ code, out: out.join(''), err: err.join('') }))
}

afterEach(closeFakeServers)

describe('docketship explain (#1014)', () => {
  const populated = () =>
    ledgerWith({
      transitions: [
        { at: '2026-10-28T17:30:00.000Z', after: { section: 'needs-you', need: 'fix', label: 'Run failed: session limit', work: 'ended', actions: ['start-new', 'open'] }, before: { section: 'running', need: null, label: 'Working', work: 'working', actions: ['open'] } },
        { at: '2026-10-28T16:00:00.000Z', after: { section: 'running', need: null, label: 'Working', work: 'working', actions: ['open'] }, before: null },
      ],
      attempts: [{ at: '2026-10-28T17:29:00.000Z', entry: { rule: 'stop-wakes', outcome: 'failed', detail: 'PR state of #1256 not read: rate limit' } }],
      launches: [{ threadId: 'dk.abc.1', kind: 'start', branch: 'story/1234-x' }],
      automation: [{ threadId: 'dk.abc.1', rule: 'wake', status: 'sent', key: 'o/r#1256', at: '2026-10-28T17:30:00.000Z' }],
    })

  it('prints the row now, the newest transition diff, attempts, threads, automation and the live build', async () => {
    const { code, out } = await run(['story:Example-Org/example-app#1234', '--ledger-db', await populated()])
    expect(code).toBe(0)
    expect(out).toContain('row: needs-you/fix — Run failed: session limit (work ended)')
    expect(out).toContain('section: running -> needs-you')
    expect(out).toContain('label: Working -> Run failed: session limit')
    expect(out).toContain('stop-wakes failed: PR state of #1256 not read: rate limit')
    expect(out).toContain('dk.abc.1  start  story/1234-x')
    expect(out).toContain('wake sent key=o/r#1256')
    expect(out).toContain('page build: abc1234')
    expect(out).toContain('develop:    def5678')
  })

  // #4115: no launchd job starts a bridge, so a run with no hub and no --page-url has no page to read the build id from.
  it('#4115: with no hub and no --page-url, reads no page and prints no build', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch')
    try {
      const out: string[] = []
      const code = await explainMain(['story:Example-Org/example-app#1234', '--ledger-db', await populated()], { out: (t) => out.push(t), err: () => undefined, developHead: () => 'def5678', remoteShells: async () => [], env: {}, configPath: '/nonexistent/config.json' })
      expect(code).toBe(0)
      expect(fetched).not.toHaveBeenCalled()
      expect(out.join('')).toContain('page build: (no answer)')
    } finally {
      fetched.mockRestore()
    }
  })

  // STL-2: each transition line names the story's state and the table row that decided it.
  it('prints the state name and the deciding row on each transition line', async () => {
    const ledger = await ledgerWith({
      transitions: [
        { at: '2026-11-19T10:30:00.000Z', after: { section: 'needs-you', need: 'answer', label: 'Asks again', work: 'none', state: 'Answer', decidedBy: 'decision-over-review' }, before: { section: 'needs-you', need: 'answer', label: 'Asks', work: 'none', state: 'Answer', decidedBy: 'decision-over-review' } },
        { at: '2026-11-19T10:00:00.000Z', after: { section: 'needs-you', need: 'answer', label: 'Asks', work: 'none', state: 'Answer', decidedBy: 'decision-over-review' }, before: { section: 'waiting', need: null, label: 'In review', work: 'none', state: 'InReview', decidedBy: 'in-review' } },
        { at: '2026-11-19T09:00:00.000Z', after: { section: 'waiting', need: null, label: 'In review', work: 'none', state: 'InReview', decidedBy: 'in-review' }, before: null },
      ],
    })
    const { code, out } = await run(['story:Example-Org/example-app#1234', '--ledger-db', ledger])
    expect(code).toBe(0)
    const lines = out.split('\n').filter((line) => line.includes('decidedBy'))
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('label: Asks -> Asks again; state: Answer; decidedBy: decision-over-review')
    expect(lines[1]).toContain('section: waiting -> needs-you')
    expect(lines[1]).toContain('state: InReview -> Answer; decidedBy: in-review -> decision-over-review')
    expect(lines[2]).toContain('state: (none) -> InReview; decidedBy: (none) -> in-review')
  })

  it('prints a transition whose saved before-snapshot has no state fields without a phantom state change', async () => {
    const ledger = await ledgerWith({
      transitions: [{ at: '2026-11-19T10:00:00.000Z', after: { section: 'needs-you', need: 'answer', label: 'Asks', work: 'none', state: 'Answer', decidedBy: 'answer' }, before: { section: 'waiting', need: null, label: 'In review', work: 'none' } }],
    })
    const { out } = await run(['story:Example-Org/example-app#1234', '--ledger-db', ledger])
    expect(out).toContain('section: waiting -> needs-you')
    expect(out).toContain('state: Answer; decidedBy: answer')
    expect(out).not.toContain('(none) -> Answer')
  })

  // STL-3: each transition line names the window the change happened in and the events that may have caused it.
  it('prints the window and the cause on each transition line, and nothing for an entry written before STL-3', async () => {
    const after = { section: 'needs-you', need: 'answer', label: 'Asks', work: 'none', state: 'Answer', decidedBy: 'answer' }
    const ledger = await ledgerWith({
      transitions: [
        { at: '2026-11-19T10:30:00.000Z', after: { ...after, label: 'Asks again' }, before: after, window: { since: '2026-11-19T10:10:00.000Z', until: '2026-11-19T10:30:00.000Z' }, cause: [{ kind: 'op', ref: 'req-snooze-1', at: '2026-11-19T10:20:00.000Z', detail: 'snooze' }, { kind: 'webhook', ref: 'delivery-9', at: '2026-11-19T10:25:00.000Z', detail: 'issues' }] },
        { at: '2026-11-19T10:00:00.000Z', after, before: { ...after, label: 'Earlier' }, window: { since: null, until: '2026-11-19T10:00:00.000Z' }, cause: [] },
        { at: '2026-11-19T09:00:00.000Z', after: { ...after, label: 'Earlier' }, before: null },
      ],
    })
    const { code, out } = await run(['story:Example-Org/example-app#1234', '--ledger-db', ledger])
    expect(code).toBe(0)
    const lines = out.split('\n').filter((line) => line.includes('decidedBy'))
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('window: 2026-11-19T10:10:00.000Z to 2026-11-19T10:30:00.000Z; cause: op req-snooze-1 (snooze), webhook delivery-9 (issues)')
    expect(lines[1]).toContain('window: (none) to 2026-11-19T10:00:00.000Z; cause: (none)')
    expect(lines[2]).not.toContain('window:')
    expect(lines[2]).not.toContain('cause:')
  })

  it('emits JSON with the same parts', async () => {
    const { code, out } = await run(['story:Example-Org/example-app#1234', '--ledger-db', await populated(), '--json'])
    expect(code).toBe(0)
    const parsed = JSON.parse(out) as { row: { section: string }; launches: unknown[]; automation: unknown[]; live: { build: string } }
    expect(parsed.row.section).toBe('needs-you')
    expect(parsed.launches).toHaveLength(1)
    expect(parsed.automation).toHaveLength(1)
    expect(parsed.live.build).toBe('abc1234')
  })

  it('says so when the subject was never started', async () => {
    const { code, out } = await run(['story:Example-Org/example-app#9999', '--ledger-db', await ledgerWith({})])
    expect(code).toBe(0)
    expect(out).toContain('row: (no transition logged)')
    expect(out).toContain('(no launch: a hand thread')
  })

  // #1268: `hand:<threadId>` is the log subject of a hand thread; its newest attempts say which guard held it open.
  it('names the guard that held a hand thread', async () => {
    const ledger = await ledgerWith({ entries: [['hand:thread-1', 'automation', 'attempt', '2026-10-31T01:00:00.000Z', { rule: 'settle-hand', outcome: 'skipped', detail: 'held: open question: the thread waits on a person' }]] })
    const { code, out } = await run(['hand:thread-1', '--ledger-db', ledger])
    expect(code).toBe(0)
    expect(out).toContain('settle-hand skipped: held: open question: the thread waits on a person')
  })

  it('exits 1 with usage when the subject is missing, and 1 for an unknown flag', async () => {
    expect((await run([])).code).toBe(1)
    expect((await run([])).err).toContain('usage: docketship explain')
    expect((await run(['--nope'])).code).toBe(1)
  })

  // #2132: the row log comes from the shared store when the bridge has one, else from `state.db` beside picker.db.
  it('reads the transitions and attempts from the shared store the bridge writes to, not from state.db', async () => {
    const ledger = await ledgerWith({ transitions: [{ at: '2026-10-28T10:00:00.000Z', after: { section: 'held', need: null, label: 'On hold', work: 'none', actions: [] } }] })
    const shared = createMemoryStateStore()
    await shared.append('rowlog:core:Example-Org/example-app#1234', { at: '2026-10-29T10:00:00.000Z', kind: 'transition', layer: 'core', entry: { before: null, after: { section: 'ready', need: null, label: 'Ready to start', work: 'none', actions: ['start'] } } })
    await shared.append('rowlog:action:Example-Org/example-app#1234', { at: '2026-10-29T10:01:00.000Z', kind: 'attempt', layer: 'action', entry: { op: 'start', outcome: 'accepted', requestId: 'r1', actor: 'james', durationMs: 1, httpStatus: 202 } })
    const out: string[] = []
    const code = await explainMain(['story:Example-Org/example-app#1234', '--ledger-db', ledger], { out: (t) => out.push(t), err: () => undefined, buildId: async () => null, developHead: () => null, remoteShells: async () => [], rowLogStore: () => shared, env: {}, configPath: '/nonexistent/config.json' })
    expect(code).toBe(0)
    expect(out.join('')).toContain('row: ready — Ready to start')
    expect(out.join('')).toContain('start accepted')
    expect(out.join('')).not.toContain('On hold')
  })

  it('lists only the subject it was asked about, newest first, five transitions and five attempts', async () => {
    const at = (n: number): string => new Date(Date.parse('2026-10-28T10:00:00.000Z') + n * 60_000).toISOString()
    const ledger = await ledgerWith({
      transitions: Array.from({ length: 7 }, (_, n) => ({ at: at(n), after: { section: n % 2 === 0 ? 'ready' : 'held', need: null, label: `L${n}`, work: 'none', actions: [] } })),
      entries: [['Example-Org/example-app#9', 'core', 'transition', at(99), { before: null, after: { section: 'done', need: null, label: 'Other subject', work: 'none', actions: [] } }]],
    })
    const { out } = await run(['story:Example-Org/example-app#1234', '--ledger-db', ledger, '--json'])
    const parsed = JSON.parse(out) as { transitions: Array<{ at: string }> }
    expect(parsed.transitions.map((t) => t.at)).toEqual([at(6), at(5), at(4), at(3), at(2)])
    expect(out).not.toContain('Other subject')
  })

  it('exits 1 naming the missing store when no shared store is configured and state.db does not exist', async () => {
    const dir = tmpDir('explain-nostate-')
    const db = new DatabaseSync(join(dir, 'picker.db'))
    db.exec('create table launch (thread_id text primary key, subject_key text not null, kind text not null, branch text, created_at text not null); create table automation (thread_id text not null, rule text not null, key text, value text, at text not null, command_id text not null default \'c\', status text not null default \'sent\')')
    db.close()
    const { code, err } = await run(['story:o/r#1', '--ledger-db', join(dir, 'picker.db')])
    expect(code).toBe(1)
    expect(err).toContain('no row log')
    expect(err).toContain('state.db')
  })

  it('exits 1 when the ledger is missing', async () => {
    const { code, err } = await run(['story:o/r#1', '--ledger-db', '/nonexistent/picker.db'])
    expect(code).toBe(1)
    expect(err).toContain('no ledger at')
  })

  // #1329: the remote shell's `status` is what the derive read, and this command is where a reader can see it.
  const REMOTE_THREAD = 'dk.cHI6RXhhbXBsZS1PcmcvZXhhbXBsZS1hcHAjMTI4NQ.9a64ca73-e03b-40c7-901b-8e7321f466b1'
  const REMOTE_RUN = `run:thread:${REMOTE_THREAD}:ordinal:1`

  it('prints the shell status and latestRunId a remote environment read for a thread the subject names', async () => {
    const { code, out } = await run(['pr:Example-Org/example-app#1285', '--ledger-db', await ledgerWith({})], async () => [
      {
        environment: 'beta',
        problem: null,
        threads: [
          { id: REMOTE_THREAD, status: 'failed', latestRunId: REMOTE_RUN, pulls: [{ repo: 'Example-Org/example-app', number: 1285 }] },
          { id: 'dk.other.1', status: 'running', latestRunId: 'run-2', pulls: [] },
        ],
      },
    ])
    expect(code).toBe(0)
    expect(out).toContain('remote shell')
    expect(out).toContain(`${REMOTE_THREAD}  status: failed (live read)  latestRunId: ${REMOTE_RUN}`)
    expect(out).not.toContain('dk.other.1')
  })

  it('names a remote thread by the PR it links when its id names no subject', async () => {
    const providerThread = 'thread:provider:claudeAgent:native-thread:abc'
    const { out } = await run(['pr:Example-Org/example-app#1285', '--ledger-db', await ledgerWith({})], async () => [
      { environment: 'beta', problem: null, threads: [{ id: providerThread, status: 'idle', latestRunId: null, pulls: [{ repo: 'Example-Org/example-app', number: 1285 }] }] },
    ])
    expect(out).toContain(`${providerThread}  status: idle (live read)  latestRunId: (none)`)
  })

  it('names a remote thread by the dk. subject in its own id', async () => {
    const { out } = await run(['story:Example-Org/example-app#1264', '--ledger-db', await ledgerWith({})], async () => [
      { environment: 'beta', problem: null, threads: [{ id: 'dk.c3Rvcnk6RXhhbXBsZS1PcmcvZXhhbXBsZS1hcHAjMTI2NA.a7efd09b-60f2-4e11-9999-000000000000', status: 'completed', latestRunId: 'run-12', pulls: [] }] },
    ])
    expect(out).toContain('status: completed (live read)  latestRunId: run-12')
  })

  it('prints the environment and why it did not answer, and says so when no remote thread names the subject', async () => {
    const { out } = await run(['pr:Example-Org/example-app#1285', '--ledger-db', await ledgerWith({})], async () => [{ environment: 'beta', problem: 'no answer within 5000 ms', threads: [] }])
    expect(out).toContain("beta  (not read: no answer within 5000 ms; the bridge's rows read its last good threads, marked stale, and take no ending from them)")
    expect(out).toContain('(no remote thread names this subject)')
  })

  // #1361: the bridge's picker.db holds an environment's last good threads from the moment its read failed; this command is where a reader sees them.
  const heldRead = async (threads: Array<Record<string, unknown>>, at = '2026-11-01T09:30:00.000Z', source = 'remote-threads:beta'): Promise<string> => {
    const path = await ledgerWith({})
    const db = new DatabaseSync(path)
    db.exec('create table snapshot (source text primary key, taken_at text not null, body text not null)')
    db.prepare('insert into snapshot (source, taken_at, body) values (?, ?, ?)').run(source, at, JSON.stringify({ environment: 'beta', threads }))
    db.close()
    return path
  }
  const heldThread = (over: Record<string, unknown> = {}) => ({ id: REMOTE_THREAD, status: 'running', latestRunId: REMOTE_RUN, pulls: [{ repo: 'Example-Org/example-app', number: 1285 }], ...over })

  it('lists the threads the bridge holds for an unreachable environment, with status and the last good read time (#1361)', async () => {
    const ledger = await heldRead([heldThread(), heldThread({ id: 'dk.other.1', pulls: [] })])
    const { code, out } = await run(['pr:Example-Org/example-app#1285', '--ledger-db', ledger], async () => [{ id: 'beta', environment: 'beta', problem: 'no answer within 10000 ms', threads: [] }])
    expect(code).toBe(0)
    expect(out).toContain('beta  (not read: no answer within 10000 ms;')
    expect(out).toContain(`beta  ${REMOTE_THREAD}  status: running (last good read at 2026-11-01T09:30:00.000Z)  latestRunId: ${REMOTE_RUN}`)
    expect(out).not.toContain('dk.other.1')
    expect(out).not.toContain('(no remote thread names this subject)')
  })

  it('says the bridge holds no last good read when the environment has no record (#1361)', async () => {
    const { out } = await run(['pr:Example-Org/example-app#1285', '--ledger-db', await heldRead([heldThread()], undefined, 'remote-threads:venus')], async () => [{ id: 'beta', environment: 'beta', problem: 'down', threads: [] }])
    expect(out).toContain('(the bridge holds no last good read of beta)')
    expect(out).not.toContain(REMOTE_THREAD)
  })

  it('lists no held thread for an environment that answered, so a stale record is not read as live (#1361)', async () => {
    const { out } = await run(['pr:Example-Org/example-app#1285', '--ledger-db', await heldRead([heldThread()])], async () => [{ id: 'beta', environment: 'beta', problem: null, threads: [] }])
    expect(out).not.toContain('last good read at')
  })

  it('emits the held threads in JSON (#1361)', async () => {
    const { out } = await run(['pr:Example-Org/example-app#1285', '--ledger-db', await heldRead([heldThread()]), '--json'], async () => [{ id: 'beta', environment: 'beta', problem: 'down', threads: [] }])
    const parsed = JSON.parse(out) as { remoteShell: Array<{ threads: unknown[] }> }
    expect(parsed.remoteShell[0]?.threads).toEqual([{ id: REMOTE_THREAD, status: 'running', latestRunId: REMOTE_RUN, pulls: [{ repo: 'Example-Org/example-app', number: 1285 }], lastGoodAt: '2026-11-01T09:30:00.000Z' }])
  })

  it('says there is no remote environment when none is configured', async () => {
    const { out } = await run(['pr:Example-Org/example-app#1285', '--ledger-db', await ledgerWith({})])
    expect(out).toContain('remote shell')
    expect(out).toContain('(no remote environment configured)')
  })

  it('emits the remote shell read in JSON', async () => {
    const { out } = await run(['pr:Example-Org/example-app#1285', '--ledger-db', await ledgerWith({}), '--json'], async () => [
      { environment: 'beta', problem: null, threads: [{ id: REMOTE_THREAD, status: 'failed', latestRunId: REMOTE_RUN, pulls: [] }] },
    ])
    const parsed = JSON.parse(out) as { remoteShell: Array<{ environment: string; threads: Array<{ status: string }> }> }
    expect(parsed.remoteShell[0]?.threads).toEqual([{ id: REMOTE_THREAD, status: 'failed', latestRunId: REMOTE_RUN, pulls: [] }])
  })

  it('writes nothing to the ledger or the state store', async () => {
    const path = await populated()
    const stateFile = join(path, '..', 'state.db')
    const before = createHash('sha256').update(readFileSync(path)).digest('hex')
    const stateBefore = createHash('sha256').update(readFileSync(stateFile)).digest('hex')
    await run(['story:Example-Org/example-app#1234', '--ledger-db', path])
    expect(createHash('sha256').update(readFileSync(path)).digest('hex')).toBe(before)
    expect(createHash('sha256').update(readFileSync(stateFile)).digest('hex')).toBe(stateBefore)
  })

  // docketship#1376: a thread on an environment linked to T3 Connect (#1342) is on no `config.environments` entry, and `explain` reads its shell all the same.
  // These tests reach the default reader (`defaultRemoteShells`) through a `config.json` and loopback stand-ins for the relay and the remote T3s.
  describe('T3 Connect environments (#1376)', () => {
    const SUBJECT = 'pr:acme/widgets#9'
    const THREAD = threadIdFor(SUBJECT, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
    const OTHER = threadIdFor('pr:acme/widgets#3', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    const keyPair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const privateJwk = keyPair.privateKey.export({ format: 'jwk' }) as { d: string }
    const KEY = JSON.stringify(privateJwk)
    const CONNECT_ENV = { T3_CONNECT_TOKEN: ACCESS_TOKEN, T3_CONNECT_DPOP_KEY: KEY }

    /** A `config.json` in a temp directory; `environments` lists none unless the test passes some. */
    function configFor(relayOrigin: string, environments: unknown[] = []): string {
      const path = join(tmpDir('explain-config-'), 'config.json')
      writeFileSync(path, JSON.stringify({ t3Url: 'http://127.0.0.1:1', default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' }, runtimeMode: 'full-access', interactionMode: 'default' }, ...(environments.length === 0 ? {} : { environments }), t3Connect: { origin: relayOrigin, accessTokenEnv: 'T3_CONNECT_TOKEN', dpopKeyEnv: 'T3_CONNECT_DPOP_KEY' } }))
      return path
    }

    /** `explain` with the default remote shell reader: the config and the environment come from the test, the T3s from loopback. */
    async function runDefault(argv: string[], configPath: string, env: NodeJS.ProcessEnv) {
      const out: string[] = []
      const err: string[] = []
      const io: ExplainIo = { out: (t) => out.push(t), err: (t) => err.push(t), buildId: async () => 'abc1234', developHead: () => 'def5678', configPath, env }
      return explainMain([...argv, '--ledger-db', await ledgerWith({})], io).then((code) => ({ code, out: out.join(''), err: err.join('') }))
    }

    it('prints the shell status and latestRunId of a thread on the second environment T3 Connect lists, with no environment in config.json', async () => {
      const [urlA, urlB] = await Promise.all([remoteT3(OTHER, 'cred-a'), remoteT3(THREAD, 'cred-b', { status: 'failed', latestRunId: 'run-9' })])
      const { origin } = await relay([
        { environmentId: 'env-a', label: 'Beta', httpBaseUrl: urlA, credential: 'cred-a' },
        { environmentId: 'env-b', label: 'Venus', httpBaseUrl: urlB, credential: 'cred-b' },
      ])
      const { code, out } = await runDefault([SUBJECT], configFor(origin), CONNECT_ENV)
      expect(code).toBe(0)
      expect(out).toContain(`Venus  ${THREAD}  status: failed (live read)  latestRunId: run-9`)
      expect(out).not.toContain('(no remote environment configured)')
      expect(out).not.toContain(OTHER)
    })

    it('prints one line for a thread that config.environments and T3 Connect both list', async () => {
      const url = await remoteT3(THREAD, 'cred-a', { status: 'running', latestRunId: 'run-4' })
      const { origin } = await relay([{ environmentId: 'env-a', label: 'Beta (connect)', httpBaseUrl: url, credential: 'cred-a' }])
      const config = configFor(origin, [{ id: 'beta', label: 'Beta (config)', t3Url: url, tokenEnv: 'BETA_TOKEN' }])
      const { out } = await runDefault([SUBJECT], config, { ...CONNECT_ENV, BETA_TOKEN: 'cred-a' })
      expect(out.split(THREAD)).toHaveLength(2)
      expect(out).toContain(`Beta (config)  ${THREAD}  status: running (live read)  latestRunId: run-4`)
    })

    it('prints (not read: <reason>) for a T3 Connect that answers 401, keeps the configured remote threads, and leaks no credential', async () => {
      const url = await remoteT3(THREAD, 'cred-a')
      const { origin } = await relay([])
      const config = configFor(origin, [{ id: 'beta', label: 'Beta', t3Url: url, tokenEnv: 'BETA_TOKEN' }])
      const { code, out } = await runDefault([SUBJECT], config, { T3_CONNECT_TOKEN: 'wrong-access-token', T3_CONNECT_DPOP_KEY: KEY, BETA_TOKEN: 'cred-a' })
      expect(code).toBe(0)
      expect(out).toMatch(/T3 Connect {2}\(not read: .*401.*\)/)
      expect(out).toContain(`Beta  ${THREAD}  status: running (live read)  latestRunId: run-1`)
      for (const secret of ['wrong-access-token', privateJwk.d, 'cred-a']) expect(out).not.toContain(secret)
    })

    it('carries the T3 Connect environment in remoteShell of --json, with the fields of a configured one', async () => {
      const url = await remoteT3(THREAD, 'cred-b', { status: 'failed', latestRunId: 'run-9' })
      const { origin } = await relay([{ environmentId: 'env-b', label: 'Venus', httpBaseUrl: url, credential: 'cred-b' }])
      const { out } = await runDefault([SUBJECT, '--json'], configFor(origin), CONNECT_ENV)
      const parsed = JSON.parse(out) as { remoteShell: Array<{ environment: string; problem: string | null; threads: Array<{ id: string; status: string; latestRunId: string | null }> }> }
      expect(parsed.remoteShell).toEqual([{ id: 'connect-env-b', environment: 'Venus', problem: null, threads: [{ id: THREAD, status: 'failed', latestRunId: 'run-9', pulls: [] }] }])
    })
  })
  // #2204: the row log lives in `rowlog:<layer>:<subject>` streams; `docketship repo-rename` moves them to the new subject, entries verbatim.
  describe('after a repo rename (#2204)', () => {
    const FROM = 'acme/widgets'
    const TO = 'acme/gadgets'
    const ready = { section: 'ready', need: null, label: 'Ready to start', work: 'none', actions: ['start'] }
    const failed = { section: 'needs-you', need: 'fix', label: 'Run failed', work: 'ended', actions: ['start-new'] }

    async function renamed(seed: (store: ReturnType<typeof createMemoryStateStore>) => Promise<void>) {
      const store = createMemoryStateStore()
      await seed(store)
      await renameStateStore(store, { from: FROM, to: TO }, { apply: true })
      return store
    }
    const explain = async (store: ReturnType<typeof createMemoryStateStore>, subject: string): Promise<string> => {
      const ledger = await ledgerWith({})
      const out: string[] = []
      const code = await explainMain([subject, '--ledger-db', ledger, '--json'], { out: (t) => out.push(t), err: () => undefined, buildId: async () => null, developHead: () => null, remoteShells: async () => [], rowLogStore: () => store, env: {}, configPath: '/nonexistent/config.json' })
      expect(code).toBe(0)
      return out.join('')
    }
    const seedOld = async (store: ReturnType<typeof createMemoryStateStore>): Promise<void> => {
      await store.append(`rowlog:core:${FROM}#7`, { at: '2026-11-01T10:00:00.000Z', kind: 'transition', layer: 'core', entry: { before: null, after: ready } })
      await store.append(`rowlog:core:${FROM}#7`, { at: '2026-11-01T11:00:00.000Z', kind: 'transition', layer: 'core', entry: { before: ready, after: failed } })
      await store.append(`rowlog:automation:${FROM}#7`, { at: '2026-11-01T11:01:00.000Z', kind: 'attempt', layer: 'automation', entry: { rule: 'stop-wakes', outcome: 'failed', detail: 'rate limit' } })
      await store.append(`rowlog:action:${FROM}#7`, { at: '2026-11-01T11:02:00.000Z', kind: 'attempt', layer: 'action', entry: { op: 'start', outcome: 'accepted', requestId: 'r1', actor: 'james', durationMs: 1, httpStatus: 202 } })
      await store.putRecords(ROW_LOG_SUBJECT_SET, { [`${FROM}#7`]: '2026-11-01T10:00:00.000Z' })
    }

    it('prints the transitions and attempts written under the old repo name', async () => {
      const store = await renamed(seedOld)
      const parsed = JSON.parse(await explain(store, `story:${TO}#7`)) as { transitions: Array<{ at: string }>; attempts: Array<{ at: string; layer: string }> }
      expect(parsed.transitions.map((t) => t.at)).toEqual(['2026-11-01T11:00:00.000Z', '2026-11-01T10:00:00.000Z'])
      expect(parsed.attempts.map((a) => `${a.layer}@${a.at}`)).toEqual(['action@2026-11-01T11:02:00.000Z', 'automation@2026-11-01T11:01:00.000Z'])
    })

    it('keeps an entry already written under the new name, and indexes the new subject instead of the old one', async () => {
      const store = await renamed(async (s) => {
        await seedOld(s)
        await s.append(`rowlog:core:${TO}#7`, { at: '2026-11-02T09:00:00.000Z', kind: 'transition', layer: 'core', entry: { before: failed, after: ready } })
      })
      const parsed = JSON.parse(await explain(store, `story:${TO}#7`)) as { transitions: Array<{ at: string }> }
      expect(parsed.transitions.map((t) => t.at)).toEqual(['2026-11-02T09:00:00.000Z', '2026-11-01T11:00:00.000Z', '2026-11-01T10:00:00.000Z'])
      expect(Object.keys(await store.getAllRecords(ROW_LOG_SUBJECT_SET))).toEqual([`${TO}#7`])
    })

    it('leaves the log of a repo whose name only starts with the old name', async () => {
      const store = await renamed(async (s) => {
        await seedOld(s)
        await s.append(`rowlog:core:${FROM}-x#7`, { at: '2026-11-01T12:00:00.000Z', kind: 'transition', layer: 'core', entry: { before: null, after: ready } })
        await s.putRecords(ROW_LOG_SUBJECT_SET, { [`${FROM}-x#7`]: '2026-11-01T12:00:00.000Z' })
      })
      expect(Object.keys(await store.getAllRecords(ROW_LOG_SUBJECT_SET)).sort()).toEqual([`${TO}#7`, `${FROM}-x#7`])
      expect(await store.readAfter(`rowlog:core:${TO}-x#7`, '0', {})).toEqual([])
    })
  })
})
