import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { createLedger } from '../../src/launch/ledger.js'
import { openSnapshotStore } from '../../src/producer/runtime/storage.js'
import { writeThreadSubject } from '../helpers/thread-subject.js'
import { tmpDir } from '../helpers/tmp.js'

function ledger() {
  const db = openSnapshotStore(':memory:')
  return { db, ledger: createLedger(db) }
}

const base = { subjectKey: 'story:a/b#1', kind: 'start' as const, branch: 'story/1-x', args: { option: { id: 'a/b#1' } } }

describe('launch ledger (reqts/row-lifecycle.md §5.2)', () => {
  it('stores a record with attempts 1 and no error, and reads its args back', () => {
    const { ledger: l } = ledger()
    l.insertLaunch({ ...base, threadId: 'dk.t1', commandId: 'c1', at: '2026-10-09T10:00:00.000Z' })
    expect(l.get('dk.t1')).toEqual({
      threadId: 'dk.t1',
      subjectKey: 'story:a/b#1',
      kind: 'start',
      commandId: 'c1',
      attempts: 1,
      branch: 'story/1-x',
      args: { option: { id: 'a/b#1' } },
      createdAt: '2026-10-09T10:00:00.000Z',
      attemptedAt: '2026-10-09T10:00:00.000Z',
      sentAt: null,
      step: 'worktree',
      errorCode: null,
      errorText: null,
      dismissedAt: null,
      failedBuild: null,
    })
  })

  it('answers the newest record for a subject by created_at, newest insert on a tie', () => {
    const { ledger: l } = ledger()
    l.insertLaunch({ ...base, threadId: 'dk.old', commandId: 'c1', at: '2026-10-09T10:00:00.000Z' })
    l.insertLaunch({ ...base, threadId: 'dk.new', commandId: 'c2', at: '2026-10-09T10:00:00.000Z' })
    l.insertLaunch({ ...base, subjectKey: 'story:other#2', threadId: 'dk.other', commandId: 'c3', at: '2026-10-09T11:00:00.000Z' })
    expect(l.latest('story:a/b#1')?.threadId).toBe('dk.new')
    expect(l.latest('story:nothing#9')).toBeUndefined()
  })

  it('retry updates the record in place: clears the error, counts the attempt, keeps the thread id', () => {
    const { ledger: l } = ledger()
    l.insertLaunch({ ...base, threadId: 'dk.t1', commandId: 'c1', at: '2026-10-09T10:00:00.000Z' })
    l.setLaunchError('dk.t1', 't3-rejected', 'T3 said no')
    expect(l.get('dk.t1')).toMatchObject({ errorCode: 't3-rejected', errorText: 'T3 said no' })
    const retried = l.retryLaunch('dk.t1', { commandId: 'c2', args: { option: { id: 'a/b#1' }, again: true }, at: '2026-10-09T10:05:00.000Z' })
    expect(retried).toMatchObject({
      threadId: 'dk.t1',
      commandId: 'c2',
      attempts: 2,
      createdAt: '2026-10-09T10:00:00.000Z',
      attemptedAt: '2026-10-09T10:05:00.000Z',
      errorCode: null,
      errorText: null,
      args: { option: { id: 'a/b#1' }, again: true },
    })
    expect(l.launches()).toHaveLength(1)
  })

  // docketship#530: the listed deadline counts from the send of launchThread, which the record stamps as sentAt.
  it('markSent stamps sentAt once the launch is sent, and counts as a write', () => {
    const { ledger: l } = ledger()
    l.insertLaunch({ ...base, threadId: 'dk.t1', commandId: 'c1', at: '2026-10-09T10:00:00.000Z' })
    const before = l.version
    l.markSent('dk.t1', '2026-10-09T10:01:08.000Z')
    expect(l.get('dk.t1')).toMatchObject({ attemptedAt: '2026-10-09T10:00:00.000Z', sentAt: '2026-10-09T10:01:08.000Z' })
    expect(l.version).toBe(before + 1)
  })

  it('retry clears sentAt, so the new attempt is unsent until it sends', () => {
    const { ledger: l } = ledger()
    l.insertLaunch({ ...base, threadId: 'dk.t1', commandId: 'c1', at: '2026-10-09T10:00:00.000Z' })
    l.markSent('dk.t1', '2026-10-09T10:00:05.000Z')
    l.setLaunchError('dk.t1', 'not-listed', 'late')
    expect(l.retryLaunch('dk.t1', { commandId: 'c1', at: '2026-10-09T10:05:00.000Z' }).sentAt).toBeNull()
  })

  // docketship#554: the record stores which launch step the attempt is on.
  it('sentModel reads back the model last set for a thread, and nothing for a thread with none (#835)', () => {
    const { ledger: l } = ledger()
    expect(l.sentModel('dk.t1')).toBeUndefined()
    l.setSentModel('dk.t1', { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' })
    expect(l.sentModel('dk.t1')).toEqual({ instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' })
    expect(l.sentModel('dk.t2')).toBeUndefined()
    l.setSentModel('dk.t1', { instanceId: 'openrouter', model: 'xiaomi/mimo-v2.6-pro' })
    expect(l.sentModel('dk.t1')).toEqual({ instanceId: 'openrouter', model: 'xiaomi/mimo-v2.6-pro' })
  })

  it('sentModel keeps the options and returns no options key for a model sent without any (#835)', () => {
    const { ledger: l } = ledger()
    l.setSentModel('dk.t1', { instanceId: 'claudeAgent', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'high' }, { id: 'fast', value: true }] })
    l.setSentModel('dk.t2', { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' })
    expect(l.sentModel('dk.t1')).toEqual({ instanceId: 'claudeAgent', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'high' }, { id: 'fast', value: true }] })
    expect(Object.keys(l.sentModel('dk.t2') ?? {})).toEqual(['instanceId', 'model'])
  })

  it('opens a picker.db whose sent_model table has no options column and keeps its rows (#835)', () => {
    const dir = tmpDir('sent-model-')
    const path = join(dir, 'picker.db')
    const old = new DatabaseSync(path)
    old.exec('CREATE TABLE sent_model (thread_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL, model TEXT NOT NULL)')
    old.prepare('INSERT INTO sent_model VALUES (?, ?, ?)').run('dk.old', 'claudeAgent', 'claude-sonnet-5-5')
    old.close()
    const l = createLedger(openSnapshotStore(path))
    expect(l.sentModel('dk.old')).toEqual({ instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' })
    l.setSentModel('dk.new', { instanceId: 'claudeAgent', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'low' }] })
    expect(l.sentModel('dk.new')?.options).toEqual([{ id: 'effort', value: 'low' }])
  })

  it('a sent model is not row state, so its write does not wake the write listeners (#835)', () => {
    const { ledger: l } = ledger()
    let woken = 0
    l.onWrite(() => woken++)
    l.setSentModel('dk.t1', { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' })
    expect(woken).toBe(0)
    expect(l.version).toBe(0)
  })

  it('setStep stores the step and counts as a write; a retry starts again at the worktree', () => {
    const { ledger: l } = ledger()
    l.insertLaunch({ ...base, threadId: 'dk.t1', commandId: 'c1', at: '2026-10-09T10:00:00.000Z' })
    const before = l.version
    l.setStep('dk.t1', 'thread')
    expect(l.get('dk.t1')?.step).toBe('thread')
    expect(l.version).toBe(before + 1)
    l.setLaunchError('dk.t1', 't3-rejected', 'no')
    expect(l.retryLaunch('dk.t1', { commandId: 'c2', at: '2026-10-09T10:05:00.000Z' }).step).toBe('worktree')
  })

  it('opens a picker.db written before the step column existed, reading an unsent launch as worktree and a sent one as thread', () => {
    const file = join(tmpDir('dk554-'), 'picker.db')
    const old = new DatabaseSync(file)
    old.exec(`CREATE TABLE launch (thread_id TEXT PRIMARY KEY, subject_key TEXT NOT NULL, kind TEXT NOT NULL, command_id TEXT, attempts INTEGER NOT NULL DEFAULT 1, branch TEXT, args_json TEXT NOT NULL, created_at TEXT NOT NULL, attempted_at TEXT NOT NULL, sent_at TEXT, error_code TEXT, error_text TEXT, dismissed_at TEXT)`)
    old.exec(`INSERT INTO launch (thread_id, subject_key, kind, command_id, args_json, created_at, attempted_at, sent_at) VALUES ('dk.unsent', 'story:a/b#1', 'start', 'c', 'null', '2026-10-09T10:00:00.000Z', '2026-10-09T10:00:00.000Z', NULL)`)
    old.exec(`INSERT INTO launch (thread_id, subject_key, kind, command_id, args_json, created_at, attempted_at, sent_at) VALUES ('dk.sent', 'story:a/b#2', 'start', 'c', 'null', '2026-10-09T10:00:00.000Z', '2026-10-09T10:00:00.000Z', '2026-10-09T10:00:05.000Z')`)
    old.close()
    const l = createLedger(openSnapshotStore(file))
    expect(l.get('dk.unsent')?.step).toBe('worktree')
    expect(l.get('dk.sent')?.step).toBe('thread')
  })

  it('opens a picker.db written before sentAt existed, adds the column, and reads the old record as unsent', () => {
    const file = join(tmpDir('dk530-'), 'picker.db')
    const old = new DatabaseSync(file)
    old.exec(`CREATE TABLE launch (thread_id TEXT PRIMARY KEY, subject_key TEXT NOT NULL, kind TEXT NOT NULL, command_id TEXT, attempts INTEGER NOT NULL DEFAULT 1, branch TEXT, args_json TEXT NOT NULL, created_at TEXT NOT NULL, attempted_at TEXT NOT NULL, error_code TEXT, error_text TEXT, dismissed_at TEXT)`)
    old.exec(`INSERT INTO launch (thread_id, subject_key, kind, command_id, args_json, created_at, attempted_at) VALUES ('dk.old', 'story:a/b#1', 'start', 'c', 'null', '2026-10-09T10:00:00.000Z', '2026-10-09T10:00:00.000Z')`)
    old.close()
    const l = createLedger(openSnapshotStore(file))
    expect(l.get('dk.old')?.sentAt).toBeNull()
    l.markSent('dk.old', '2026-10-09T10:00:09.000Z')
    expect(l.get('dk.old')?.sentAt).toBe('2026-10-09T10:00:09.000Z')
  })

  it('dismiss marks the record and keeps it', () => {
    const { ledger: l } = ledger()
    l.insertLaunch({ ...base, threadId: 'dk.t1', commandId: 'c1', at: '2026-10-09T10:00:00.000Z' })
    l.dismissLaunch('dk.t1', '2026-10-09T10:09:00.000Z')
    expect(l.get('dk.t1')?.dismissedAt).toBe('2026-10-09T10:09:00.000Z')
    expect(l.latest('story:a/b#1')).toBeUndefined()
    expect(l.currents().size).toBe(0)
  })

  it('currents holds the newest undismissed record per subject, and version counts writes', () => {
    const { ledger: l } = ledger()
    const v0 = l.version
    l.insertLaunch({ ...base, threadId: 'dk.a1', commandId: 'c1', at: '2026-10-09T10:00:00.000Z' })
    l.insertLaunch({ ...base, threadId: 'dk.a2', commandId: 'c2', at: '2026-10-09T10:01:00.000Z' })
    l.insertLaunch({ ...base, subjectKey: 'story:b#2', threadId: 'dk.b1', commandId: 'c3', at: '2026-10-09T10:02:00.000Z' })
    expect([...l.currents()].map(([subject, r]) => [subject, r.threadId])).toEqual([['story:a/b#1', 'dk.a2'], ['story:b#2', 'dk.b1']])
    l.dismissLaunch('dk.a2', '2026-10-09T10:03:00.000Z')
    expect(l.currents().get('story:a/b#1')?.threadId).toBe('dk.a1')
    expect(l.version).toBeGreaterThan(v0)
  })

  it('adopt writes an adopted record with no command id, once', () => {
    const { ledger: l } = ledger()
    expect(l.adopt('11111111-2222-4333-8444-555555555555', 'story:a/b#1', '2026-10-09T10:00:00.000Z')).toBe(true)
    expect(l.adopt('11111111-2222-4333-8444-555555555555', 'story:a/b#1', '2026-10-09T10:01:00.000Z')).toBe(false)
    expect(l.get('11111111-2222-4333-8444-555555555555')).toMatchObject({ kind: 'adopted', commandId: null, subjectKey: 'story:a/b#1', createdAt: '2026-10-09T10:00:00.000Z' })
  })

  it('adopts every thread_subject row once, keeping its original time', () => {
    const { db, ledger: l } = ledger()
    writeThreadSubject(db, 't-old-1', 'story:a/b#1', '2026-10-01T00:00:00.000Z')
    writeThreadSubject(db, 't-old-2', 'pr:a/b#7', '2026-10-02T00:00:00.000Z')
    l.insertLaunch({ ...base, subjectKey: 'story:a/b#1', threadId: 't-old-1', commandId: 'c1', at: '2026-10-09T10:00:00.000Z' })
    expect(l.adoptThreadSubjects()).toBe(1)
    expect(l.adoptThreadSubjects()).toBe(0)
    expect(l.get('t-old-2')).toMatchObject({ kind: 'adopted', subjectKey: 'pr:a/b#7', createdAt: '2026-10-02T00:00:00.000Z' })
    expect(l.get('t-old-1')?.kind).toBe('start')
  })

  it('survives a reopen of the same database file', () => {
    const { db, ledger: l } = ledger()
    l.insertLaunch({ ...base, threadId: 'dk.t1', commandId: 'c1', at: '2026-10-09T10:00:00.000Z' })
    expect(createLedger(db).get('dk.t1')?.commandId).toBe('c1')
  })
})

describe('automation records (reqts/row-lifecycle.md §5.3)', () => {
  const at = '2026-10-09T10:00:00.000Z'

  it('starts empty', () => {
    expect(ledger().ledger.automation()).toEqual([])
  })

  it('stores a record with its command id and reads it back oldest first', () => {
    const { ledger: l } = ledger()
    l.recordAutomation({ threadId: 'dk.t1', rule: 'nudge', key: 'm2', value: null, at: '2026-10-09T10:05:00.000Z', messageId: 'sent-2' }, 'cmd-2')
    l.recordAutomation({ threadId: 'dk.t1', rule: 'settle-on-done', key: null, value: null, at }, 'cmd-1')
    expect(l.automation()).toEqual([
      { threadId: 'dk.t1', rule: 'settle-on-done', key: null, value: null, at, messageId: null, commandId: 'cmd-1', status: 'sent', attempts: 1 },
      { threadId: 'dk.t1', rule: 'nudge', key: 'm2', value: null, at: '2026-10-09T10:05:00.000Z', messageId: 'sent-2', commandId: 'cmd-2', status: 'sent', attempts: 1 },
    ])
  })

  it('#896: a record written pending keeps its payload; mark, bump and drop change its status and attempts by command id and wake no listener', () => {
    const { ledger: l } = ledger()
    const action = { rule: 'goal' as const, threadId: 'dk.t1', subject: 'story:acme/app#1', messageId: 'm1', condition: 'x' }
    l.recordAutomation({ threadId: 'dk.t1', rule: 'goal', key: 'm1', value: null, at, messageId: 'sent-1', status: 'pending', payload: { action } }, 'cmd-1')
    l.recordAutomation({ threadId: 'dk.t1', rule: 'nudge', key: 'm2', value: null, at: '2026-10-09T10:05:00.000Z', status: 'pending', payload: { action: { rule: 'nudge', threadId: 'dk.t1', subject: 'story:acme/app#1', count: 1, messageId: 'm2' } } }, 'cmd-2')
    const seen: number[] = []
    l.onWrite(() => seen.push(l.version))
    expect(l.automation()[0]).toMatchObject({ commandId: 'cmd-1', status: 'pending', attempts: 1, payload: { action }, messageId: 'sent-1' })
    l.bumpAutomationAttempt('cmd-1')
    l.markAutomationSent('cmd-1')
    l.markAutomationDropped('cmd-2')
    expect(l.automation().map((r) => [r.commandId, r.status, r.attempts])).toEqual([['cmd-1', 'sent', 2], ['cmd-2', 'dropped', 1]])
    expect(seen).toEqual([])
  })

  it('#896: a picker.db from before the outbox gains the columns on open and reads its old rows as sent once', () => {
    const path = join(tmpDir('ledger-migrate-'), 'picker.db')
    const old = new DatabaseSync(path)
    old.exec('CREATE TABLE automation (thread_id TEXT NOT NULL, rule TEXT NOT NULL, "key" TEXT, value TEXT, at TEXT NOT NULL, command_id TEXT NOT NULL, message_id TEXT)')
    old.prepare("INSERT INTO automation VALUES ('dk.t1', 'nudge', 'm1', NULL, ?, 'old-1', NULL)").run(at)
    old.close()
    const migrated = openSnapshotStore(path)
    expect(createLedger(migrated).automation()).toMatchObject([{ commandId: 'old-1', status: 'sent', attempts: 1 }])
    migrated.close()
  })

  it('keeps the command id the send used in the table', () => {
    const { db, ledger: l } = ledger()
    l.recordAutomation({ threadId: 'dk.t1', rule: 'goal', key: 'm1', value: null, at }, 'cmd-goal')
    expect(db.prepare('SELECT command_id FROM automation').all()).toEqual([{ command_id: 'cmd-goal' }])
  })

  it('counts each record as a write and tells a listener', () => {
    const { ledger: l } = ledger()
    const seen: number[] = []
    const stop = l.onWrite(() => seen.push(l.version))
    l.recordAutomation({ threadId: 'dk.t1', rule: 'goal', key: 'm1', value: null, at }, 'c')
    stop()
    l.recordAutomation({ threadId: 'dk.t1', rule: 'goal', key: 'm2', value: null, at }, 'c2')
    expect(seen).toEqual([1])
    expect(l.version).toBe(2)
  })

  it('survives a reopen of the same database file', () => {
    const { db, ledger: l } = ledger()
    l.recordAutomation({ threadId: 'dk.t1', rule: 'auto-merge', key: 'abc123', value: null, at }, 'c')
    expect(createLedger(db).automation()).toHaveLength(1)
  })
})

describe('launch ledger snoozes (#315)', () => {
  it('stores a snooze with its until and fingerprint, ordered by subject, and replaces one set again', () => {
    const { ledger: l } = ledger()
    expect(l.snoozes()).toEqual([])
    l.setSnooze('story:a/b#2', null, 'ready')
    l.setSnooze('story:a/b#1', '2026-10-12T13:00:00.000Z', 'blocked:a/b#9')
    expect(l.snoozes()).toEqual([
      { subjectKey: 'story:a/b#1', until: '2026-10-12T13:00:00.000Z', fingerprint: 'blocked:a/b#9' },
      { subjectKey: 'story:a/b#2', until: null, fingerprint: 'ready' },
    ])
    l.setSnooze('story:a/b#2', '2026-10-13T09:00:00.000Z', 'held:marker')
    expect(l.snoozes()[1]).toEqual({ subjectKey: 'story:a/b#2', until: '2026-10-13T09:00:00.000Z', fingerprint: 'held:marker' })
  })

  it('clears one subject and leaves the others; clearing a subject with none writes nothing', () => {
    const { ledger: l } = ledger()
    l.setSnooze('story:a/b#1', null, 'ready')
    l.setSnooze('story:a/b#2', null, 'ready')
    const before = l.version
    l.clearSnooze('story:a/b#3')
    expect(l.version).toBe(before)
    l.clearSnooze('story:a/b#1')
    expect(l.snoozes().map((s) => s.subjectKey)).toEqual(['story:a/b#2'])
    expect(l.version).toBe(before + 1)
  })

  it('counts a set snooze as a write and calls the onWrite listener', () => {
    const { ledger: l } = ledger()
    let calls = 0
    l.onWrite(() => (calls += 1))
    l.setSnooze('story:a/b#1', null, 'ready')
    expect(calls).toBe(1)
  })

  it('survives a reopen of the same database file', () => {
    const { db, ledger: l } = ledger()
    l.setSnooze('story:a/b#1', null, 'ready')
    expect(createLedger(db).snoozes()).toHaveLength(1)
  })
})

const at = '2026-10-29T10:00:00.000Z'

describe('reclassifyConfigBlocks (docketship#1934)', () => {
  const DISABLED = 'Provider instance "claudeAgent" is disabled for project 329270a7-bc42-4ef4-a630-c9755b6692bd'

  it('rewrites a t3-rejected record whose text names a disabled instance to config-blocked, dismissed or not, and keeps the text', () => {
    const { ledger: l } = ledger()
    l.insertLaunch({ ...base, threadId: 'dk.live', commandId: 'c1', at })
    l.setLaunchError('dk.live', 't3-rejected', DISABLED)
    l.insertLaunch({ ...base, subjectKey: 'story:a/b#2', threadId: 'dk.gone', commandId: 'c2', at })
    l.setLaunchError('dk.gone', 't3-rejected', DISABLED)
    l.dismissLaunch('dk.gone', '2026-10-29T00:00:00.000Z')
    expect(l.reclassifyConfigBlocks()).toBe(2)
    expect(l.get('dk.live')).toMatchObject({ errorCode: 'config-blocked', errorText: DISABLED })
    expect(l.get('dk.gone')).toMatchObject({ errorCode: 'config-blocked', errorText: DISABLED, dismissedAt: '2026-10-29T00:00:00.000Z' })
  })

  it('keeps the code of a t3-rejected record with any other text, and of a record with another code', () => {
    const { ledger: l } = ledger()
    l.insertLaunch({ ...base, threadId: 'dk.other', commandId: 'c1', at })
    l.setLaunchError('dk.other', 't3-rejected', 'T3 said no')
    l.insertLaunch({ ...base, subjectKey: 'story:a/b#2', threadId: 'dk.np', commandId: 'c2', at })
    l.setLaunchError('dk.np', 'no-project', 'No project holds a/b')
    l.insertLaunch({ ...base, subjectKey: 'story:a/b#3', threadId: 'dk.ok', commandId: 'c3', at })
    expect(l.reclassifyConfigBlocks()).toBe(0)
    expect(l.get('dk.other')?.errorCode).toBe('t3-rejected')
    expect(l.get('dk.np')?.errorCode).toBe('no-project')
    expect(l.get('dk.ok')?.errorCode).toBeNull()
  })

  it('wakes onWrite only when it changed a row, and a second run changes none', () => {
    const { ledger: l } = ledger()
    let calls = 0
    l.onWrite(() => (calls += 1))
    l.reclassifyConfigBlocks()
    expect(calls).toBe(0)
    l.insertLaunch({ ...base, threadId: 'dk.t1', commandId: 'c1', at })
    l.setLaunchError('dk.t1', 't3-rejected', DISABLED)
    calls = 0
    expect(l.reclassifyConfigBlocks()).toBe(1)
    expect(calls).toBe(1)
    expect(l.reclassifyConfigBlocks()).toBe(0)
  })
})

// docketship#1996: `launches()` reads the table once per `version`; each write that changes a record starts a new read.
describe('ledger.launches() cache (docketship#1996)', () => {
  const T = '2026-10-09T10:00:00.000Z'
  const countScans = (db: ReturnType<typeof openSnapshotStore>) => {
    const scans = { n: 0 }
    const prepare = db.prepare.bind(db)
    db.prepare = ((sql: string) => {
      if (/FROM launch ORDER BY created_at DESC/.test(sql)) scans.n++
      return prepare(sql)
    }) as typeof db.prepare
    return scans
  }

  it('reads the table once for repeated calls with no write between them', () => {
    const { db, ledger: l } = ledger()
    l.insertLaunch({ ...base, threadId: 'dk.t1', commandId: 'c1', at: T })
    const scans = countScans(db)
    expect(l.launches().map((r) => r.threadId)).toEqual(['dk.t1'])
    l.launches()
    l.launches()
    expect(scans.n).toBe(1)
  })

  it('gives each caller its own array, so a caller that sorts or empties it leaves the next read whole', () => {
    const { ledger: l } = ledger()
    l.insertLaunch({ ...base, threadId: 'dk.t1', commandId: 'c1', at: T })
    l.insertLaunch({ ...base, threadId: 'dk.t2', commandId: 'c2', at: '2026-10-09T10:01:00.000Z' })
    l.launches().length = 0
    expect(l.launches().map((r) => r.threadId)).toEqual(['dk.t2', 'dk.t1'])
  })

  it('reads again after each write to the launch table', () => {
    const { ledger: l } = ledger()
    l.insertLaunch({ ...base, threadId: 'dk.t1', commandId: 'c1', at: T })
    const first = () => l.launches()[0]
    expect(first()?.errorCode).toBeNull()
    l.setLaunchError('dk.t1', 'internal', 'boom')
    expect(first()).toMatchObject({ errorCode: 'internal', errorText: 'boom' })
    l.markSent('dk.t1', T)
    expect(first()?.sentAt).toBe(T)
    l.setStep('dk.t1', 'thread')
    expect(first()?.step).toBe('thread')
    l.dismissLaunch('dk.t1', T)
    expect(first()?.dismissedAt).toBe(T)
    l.undismissLaunch('dk.t1')
    expect(first()?.dismissedAt).toBeNull()
    l.retryLaunch('dk.t1', { commandId: 'c2', at: '2026-10-09T10:05:00.000Z' })
    expect(first()).toMatchObject({ commandId: 'c2', attempts: 2 })
    expect(l.adopt('dk.t9', 'story:a/b#9', '2026-10-09T10:06:00.000Z')).toBe(true)
    expect(l.launches().map((r) => r.threadId)).toContain('dk.t9')
  })
})
