// Reads T3's statev2.sqlite since PICKER-99.
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildT3Fixture } from '../threads/t3-fixture.js';
import { readT3Threads } from '../../../../src/producer/common/t3db.js';
import { tmpDir } from '../../../helpers/tmp.js';

const tmp = () => tmpDir('t3db-');

describe('readT3Threads', () => {
  it('returns live threads with session id, status and PRs; skips archived', () => {
    const dir = tmp();
    const db = path.join(dir, 'statev2.sqlite');
    buildT3Fixture(db, '/repo', [
      { id: 't1', title: 'one', branch: 'story/A-1-x', worktree: '/wt/a', runs: ['completed', 'running'], resume: 'sess-1',
        prs: [{ number: 7, url: 'https://x/7', state: 'open' }] },
      { id: 't2', title: 'two', worktree: '/wt/a', runs: ['completed'], pendingInput: 1 },
      { id: 't3', title: 'old', archived: true },
    ]);
    const r = readT3Threads(db, '/repo');
    if (!r.ok) throw new Error(r.reason);
    expect(r.threads.map((t) => t.threadId).sort()).toEqual(['t1', 't2']);
    const t1 = r.threads.find((t) => t.threadId === 't1')!;
    expect(t1.claudeSessionId).toBe('sess-1');
    expect(t1.prs).toEqual([{ number: 7, url: 'https://x/7', state: 'open', headBranch: 'story/A-1-x' }]);
    expect(r.threads.find((t) => t.threadId === 't2')!.pendingInput).toBe(1);
  });

  it('reads a thread running while its newest run is unfinished, idle once that run ends', () => {
    const dir = tmp();
    const db = path.join(dir, 'statev2.sqlite');
    buildT3Fixture(db, '/repo', [
      { id: 'live', title: 'live', runs: ['completed', 'running'] },
      { id: 'waiting', title: 'waiting', runs: ['waiting'] },
      { id: 'done', title: 'done', runs: ['running', 'completed'] },
      { id: 'failed', title: 'failed', runs: ['failed'] },
      { id: 'fresh', title: 'no run yet' },
    ]);
    const r = readT3Threads(db, '/repo');
    if (!r.ok) throw new Error(r.reason);
    const status = Object.fromEntries(r.threads.map((t) => [t.threadId, t.sessionStatus]));
    expect(status).toEqual({ live: 'running', waiting: 'running', done: 'idle', failed: 'idle', fresh: 'idle' });
  });

  it('reads a thread running while its newest run is completed and a subagent is still open (#481)', () => {
    const dir = tmp();
    const db = path.join(dir, 'statev2.sqlite');
    buildT3Fixture(db, '/repo', [
      { id: 'delegating', title: 'delegating', branch: 'story/E-1-x', runs: ['completed'], subagents: ['completed', 'running'] },
      { id: 'waiting', title: 'waiting', runs: ['waiting'], subagents: ['running'] },
      { id: 'children-done', title: 'children done', branch: 'story/E-2-x', runs: ['completed'], subagents: ['completed', 'failed', 'cancelled', 'interrupted'] },
      { id: 'no-children', title: 'no children', runs: ['completed'] },
    ]);
    const r = readT3Threads(db, '/repo');
    if (!r.ok) throw new Error(r.reason);
    const status = Object.fromEntries(r.threads.map((t) => [t.threadId, t.sessionStatus]));
    expect(status).toEqual({ delegating: 'running', waiting: 'running', 'children-done': 'idle', 'no-children': 'idle' });
  });

  it('reads lastError from the newest attempt reason when the newest run failed', () => {
    const dir = tmp();
    const db = path.join(dir, 'statev2.sqlite');
    buildT3Fixture(db, '/repo', [
      { id: 'failed', title: 'failed', runs: ['completed', 'failed'], attemptReason: 'provider crashed' },
      { id: 'start-marker', title: 'start marker', runs: ['failed'], attemptReason: 'initial' },
      { id: 'ok', title: 'ok', runs: ['completed'], attemptReason: 'provider crashed' },
      { id: 'no-attempt', title: 'no attempt', runs: ['failed'] },
    ]);
    const r = readT3Threads(db, '/repo');
    if (!r.ok) throw new Error(r.reason);
    const err = Object.fromEntries(r.threads.map((t) => [t.threadId, t.lastError]));
    expect(err).toEqual({ failed: 'provider crashed', 'start-marker': null, ok: null, 'no-attempt': null });
  });

  it('reads lastError from the failure message of the newest run\'s error turn item', () => {
    const dir = tmp();
    const db = path.join(dir, 'statev2.sqlite');
    buildT3Fixture(db, '/repo', [
      // The live layout: attempt reason is the start marker, the text is on the run's `error` turn item.
      { id: 'live-layout', title: 'live layout', runs: ['failed'], attemptReason: 'initial', runErrors: { 1: 'Claude API rate limit reached. Try again later.' } },
      { id: 'newest-wins', title: 'newest wins', runs: ['failed', 'failed'], attemptReason: 'initial', runErrors: { 1: 'old failure', 2: 'new failure' } },
      { id: 'recovered', title: 'recovered', runs: ['failed', 'completed'], runErrors: { 1: 'old failure' } },
      { id: 'older-error-only', title: 'older error only', runs: ['failed', 'failed'], attemptReason: 'initial', runErrors: { 1: 'old failure' } },
    ]);
    const r = readT3Threads(db, '/repo');
    if (!r.ok) throw new Error(r.reason);
    const err = Object.fromEntries(r.threads.map((t) => [t.threadId, t.lastError]));
    expect(err).toEqual({
      'live-layout': 'Claude API rate limit reached. Try again later.',
      'newest-wins': 'new failure',
      recovered: null,
      'older-error-only': null,
    });
  });

  it('counts pending approvals and skips deleted threads', () => {
    const dir = tmp();
    const db = path.join(dir, 'statev2.sqlite');
    buildT3Fixture(db, '/repo', [
      { id: 't1', title: 'one', pendingApproval: 2, pendingInput: 1 },
      { id: 't2', title: 'gone', deleted: true },
    ]);
    const r = readT3Threads(db, '/repo');
    if (!r.ok) throw new Error(r.reason);
    expect(r.threads.map((t) => t.threadId)).toEqual(['t1']);
    expect(r.threads[0]).toMatchObject({ pendingApproval: 2, pendingInput: 1, branch: null, worktreePath: null });
  });

  it('reads created_at separately from updated_at', () => {
    const dir = tmp();
    const db = path.join(dir, 'statev2.sqlite');
    buildT3Fixture(db, '/repo', [
      { id: 't1', title: 'one', createdAt: '2026-09-23T09:00:00.000Z', updatedAt: '2026-09-23T12:00:00.000Z' },
    ]);
    const r = readT3Threads(db, '/repo');
    if (!r.ok) throw new Error(r.reason);
    expect(r.threads[0]!.createdAt).toBe('2026-09-23T09:00:00.000Z');
    expect(r.threads[0]!.updatedAt).toBe('2026-09-23T12:00:00.000Z');
  });

  it('filters by workspace root', () => {
    const dir = tmp();
    const db = path.join(dir, 'statev2.sqlite');
    buildT3Fixture(db, '/repo', [{ id: 't1', title: 'one' }]);
    const r = readT3Threads(db, '/other');
    expect(r.ok && r.threads.length).toBe(0);
  });

  it('a null resume cursor gives a null session id', () => {
    const dir = tmp();
    const db = path.join(dir, 'statev2.sqlite');
    buildT3Fixture(db, '/repo', [{ id: 't1', title: 'fresh', resume: null }]);
    const r = readT3Threads(db, '/repo');
    expect(r.ok && r.threads[0]!.claudeSessionId).toBeNull();
  });

  it('missing db returns ok:false with a reason', () => {
    const r = readT3Threads('/nonexistent/statev2.sqlite');
    expect(r.ok).toBe(false);
  });
});
