import { describe, expect, it, vi } from 'vitest';
import { createLedger } from '../../../src/launch/ledger.js';
import { openSnapshotStore } from '../../../src/producer/runtime/storage.js';
import { writeThreadSubject } from '../../helpers/thread-subject.js';
import { readLedger } from '../../../packages/agent/src/source/ledger.js';

describe('readLedger', () => {
  it('reads every thread_subject row as an adopted binding and leaves the other ledger tables empty', () => {
    const db = openSnapshotStore(':memory:');
    writeThreadSubject(db, 't-1', 'story:acme/app#1', '2026-10-01T00:00:00.000Z');
    writeThreadSubject(db, 't-2', 'pr:acme/app#9', '2026-10-02T00:00:00.000Z');
    expect(readLedger(db)).toEqual({
      launches: [],
      adopted: { 't-1': 'story:acme/app#1', 't-2': 'pr:acme/app#9' },
      snoozes: [],
      automation: [],
    });
    db.close();
  });

  it('returns launch records, adopted bindings and automation records from the ledger tables', () => {
    const db = openSnapshotStore(':memory:');
    const ledger = createLedger(db);
    ledger.insertLaunch({ threadId: 'dk.t1', subjectKey: 'story:acme/app#1', kind: 'start', commandId: 'c1', branch: 'story/1-x', args: {}, at: '2026-10-09T10:00:00.000Z' });
    ledger.adopt('t-old', 'story:acme/app#2', '2026-10-08T10:00:00.000Z');
    ledger.recordAutomation({ threadId: 'dk.t1', rule: 'nudge', key: 'm1', value: null, at: '2026-10-09T10:05:00.000Z' }, 'cmd');
    const snapshot = readLedger(db);
    expect(snapshot.launches.map((l) => l.threadId)).toEqual(['dk.t1']);
    expect(snapshot.launches[0]).toMatchObject({ subjectKey: 'story:acme/app#1', kind: 'start', errorCode: null });
    expect(snapshot.adopted).toEqual({ 't-old': 'story:acme/app#2' });
    expect(snapshot.automation).toEqual([{ threadId: 'dk.t1', rule: 'nudge', key: 'm1', value: null, at: '2026-10-09T10:05:00.000Z', messageId: null, commandId: 'cmd', status: 'sent', attempts: 1 }]);
    expect(snapshot.snoozes).toEqual([]);
    db.close();
  });

  it('docketship#746: marks a launch record autostart when its args carry overrides.autostart, and leaves the field off otherwise', () => {
    const db = openSnapshotStore(':memory:');
    const ledger = createLedger(db);
    const at = '2026-10-09T10:00:00.000Z';
    ledger.insertLaunch({ threadId: 'dk.auto', subjectKey: 'story:acme/app#1', kind: 'start', commandId: 'c1', branch: null, args: { option: { id: 'x' }, overrides: { autostart: true } }, at });
    ledger.insertLaunch({ threadId: 'dk.click', subjectKey: 'story:acme/app#2', kind: 'start', commandId: 'c2', branch: null, args: { option: { id: 'x' }, overrides: {} }, at });
    ledger.insertLaunch({ threadId: 'dk.bare', subjectKey: 'story:acme/app#3', kind: 'start', commandId: 'c3', branch: null, args: null, at });
    const launches = readLedger(db).launches;
    expect(launches.find((l) => l.threadId === 'dk.auto')?.autostart).toBe(true);
    expect(launches.find((l) => l.threadId === 'dk.click')).not.toHaveProperty('autostart');
    expect(launches.find((l) => l.threadId === 'dk.bare')).not.toHaveProperty('autostart');
    db.close();
  });

  it('#896: reads the environment a launch ran on from its args, and leaves the field off a local or unnamed launch', () => {
    const db = openSnapshotStore(':memory:');
    const ledger = createLedger(db);
    const at = '2026-10-09T10:00:00.000Z';
    ledger.insertLaunch({ threadId: 'dk.remote', subjectKey: 'story:acme/app#1', kind: 'start', commandId: 'c1', branch: null, args: { option: { id: 'x' }, overrides: { environmentId: 'beta' } }, at });
    ledger.insertLaunch({ threadId: 'dk.local', subjectKey: 'story:acme/app#2', kind: 'start', commandId: 'c2', branch: null, args: { option: { id: 'x' }, overrides: { environmentId: 'local' } }, at });
    ledger.insertLaunch({ threadId: 'dk.bare', subjectKey: 'story:acme/app#3', kind: 'start', commandId: 'c3', branch: null, args: { option: { id: 'x' }, overrides: {} }, at });
    const launches = readLedger(db).launches;
    expect(launches.find((l) => l.threadId === 'dk.remote')?.environmentId).toBe('beta');
    expect(launches.find((l) => l.threadId === 'dk.local')).not.toHaveProperty('environmentId');
    expect(launches.find((l) => l.threadId === 'dk.bare')).not.toHaveProperty('environmentId');
    db.close();
  });

  it('docketship#838: reads the keys a cleanup launch covers from its args into covers, and leaves the field off other launches', () => {
    const db = openSnapshotStore(':memory:');
    const ledger = createLedger(db);
    const at = '2026-10-25T10:00:00.000Z';
    const cleanup = [
      { key: 'story:acme/app#1', number: 1, title: 'one', url: 'https://github.com/acme/app/issues/1', problem: 'no epic' },
      { key: 'story:acme/app#4', number: 4, title: 'four', url: 'https://github.com/acme/app/issues/4', problem: 'Draft: no ## Done when section' },
    ];
    ledger.insertLaunch({ threadId: 'dk.clean', subjectKey: 'story:acme/app#1', kind: 'cleanup', commandId: 'c1', branch: 'cleanup/records', args: { option: { id: 'acme/app#1' }, overrides: { autostart: true, cleanup } }, at });
    ledger.insertLaunch({ threadId: 'dk.start', subjectKey: 'story:acme/app#2', kind: 'start', commandId: 'c2', branch: null, args: { option: { id: 'x' }, overrides: {} }, at });
    const launches = readLedger(db).launches;
    expect(launches.find((l) => l.threadId === 'dk.clean')).toMatchObject({ kind: 'cleanup', covers: ['story:acme/app#1', 'story:acme/app#4'] });
    expect(launches.find((l) => l.threadId === 'dk.start')).not.toHaveProperty('covers');
    db.close();
  });

  it('keeps an adopted record out of launches, so a thread T3 no longer lists never reads as a launch that failed to list', () => {
    const db = openSnapshotStore(':memory:');
    writeThreadSubject(db, 't-1', 'story:acme/app#1', '2026-10-01T00:00:00.000Z');
    createLedger(db).adoptThreadSubjects();
    expect(readLedger(db)).toMatchObject({ launches: [], adopted: { 't-1': 'story:acme/app#1' } });
    db.close();
  });

  it('reports the field of a launch row with a non-numeric attempts and skips that row, keeping the others', () => {
    const db = openSnapshotStore(':memory:');
    const insert = db.prepare(
      `INSERT INTO launch (thread_id, subject_key, kind, command_id, attempts, branch, args_json, created_at, attempted_at, error_code, error_text, dismissed_at)
       VALUES (?, ?, 'start', 'c', ?, NULL, '{}', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', NULL, NULL, NULL)`,
    );
    insert.run('dk.good', 'story:acme/app#1', 2);
    insert.run('dk.bad', 'story:acme/app#2', 'many');
    insert.run('dk.also-good', 'story:acme/app#3', 1);
    const warn = vi.fn();

    const ledger = readLedger(db, warn);

    expect(ledger.launches.map((l) => l.threadId)).toEqual(['dk.also-good', 'dk.good']);
    expect(ledger.launches.find((l) => l.threadId === 'dk.good')).toEqual({
      threadId: 'dk.good', subjectKey: 'story:acme/app#1', kind: 'start', commandId: 'c', attempts: 2, branch: null,
      createdAt: '2026-10-01T00:00:00.000Z', attemptedAt: '2026-10-01T00:00:00.000Z', sentAt: null, step: 'worktree', errorCode: null, errorText: null, dismissedAt: null,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('launch');
    expect(warn.mock.calls[0]?.[0]).toContain('dk.bad');
    expect(warn.mock.calls[0]?.[0]).toContain('attempts');
    db.close();
  });

  it('reads the snooze table into the snapshot', () => {
    const db = openSnapshotStore(':memory:');
    createLedger(db).setSnooze('story:acme/app#1', '2026-10-12T13:00:00.000Z', 'ready');
    expect(readLedger(db).snoozes).toEqual([{ subjectKey: 'story:acme/app#1', until: '2026-10-12T13:00:00.000Z', fingerprint: 'ready' }]);
    db.close();
  });

  it('throws when the automation table cannot be read, so a caller never treats unreadable history as empty', () => {
    const db = openSnapshotStore(':memory:');
    db.exec('DROP TABLE automation');
    expect(() => readLedger(db)).toThrow();
    db.close();
  });

  it('throws when the thread_subject table cannot be read', () => {
    const db = openSnapshotStore(':memory:');
    db.exec('DROP TABLE thread_subject');
    expect(() => readLedger(db)).toThrow();
    db.close();
  });

  it('throws when the snooze table cannot be read', () => {
    const db = openSnapshotStore(':memory:');
    db.exec('DROP TABLE snooze');
    expect(() => readLedger(db)).toThrow();
    db.close();
  });
});
