// docketship#2685: a thread's pending question stops holding its row needs-you once its story closes.
import { describe, expect, it } from 'vitest';
import { deriveRows } from '../../../src/core/derive.js';
import { DEFAULT_REPO_POLICY, type IssueFacts, type LaunchRecord, type Row, type Sources, type ThreadFacts } from '../../../src/core/model.js';
import { threadIdFor } from '../../../src/core/work.js';

const NOW = new Date('2026-11-09T15:00:00.000Z');
const REPO = 'acme/app';
const MIN = 60_000;
const iso = (offsetMs: number): string => new Date(NOW.getTime() + offsetMs).toISOString();

function issue(number: number, over: Partial<IssueFacts> = {}): IssueFacts {
  return {
    key: `story:${REPO}#${number}`, repo: REPO, number, kind: 'story', title: `Story ${number}`, url: `https://github.com/${REPO}/issues/${number}`,
    state: 'open', stateReason: null, createdAt: iso(-600 * MIN), updatedAt: iso(-60 * MIN), closedAt: null, labels: [], marker: null, blockedBy: [], markerRefs: [],
    hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [], children: [], epic: null, dataFindings: [], closingPrs: [], ...over,
  };
}

const closed = (number: number, over: Partial<IssueFacts> = {}): IssueFacts => issue(number, { state: 'closed', stateReason: 'COMPLETED', closedAt: iso(-10 * MIN), ...over });

function thread(threadId: string, over: Partial<ThreadFacts> = {}): ThreadFacts {
  return {
    threadId, createdAt: iso(-120 * MIN), updatedAt: iso(-30 * MIN), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null,
    relationshipToParent: null, parentThreadId: null, pullRequests: [],
    runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-120 * MIN), runId: null }],
    messages: [{ id: 'm1', role: 'assistant', createdAt: iso(-30 * MIN), text: 'done\nGOAL: the tests pass', streaming: false, createdBy: null }],
    openUserInput: null, subagents: [], ...over,
  };
}

function launch(subjectKey: string): LaunchRecord {
  return {
    threadId: threadIdFor(subjectKey, 'u1'), subjectKey, kind: 'start', commandId: 'c1', attempts: 1, branch: null, createdAt: iso(-120 * MIN), attemptedAt: iso(-120 * MIN),
    sentAt: null, step: 'worktree', errorCode: null, errorText: null, dismissedAt: null,
  };
}

function sources(issues: IssueFacts[], threads: ThreadFacts[], launches: LaunchRecord[]): Sources {
  return {
    github: { issues, prs: [], envs: [], problem: null },
    t3: { threads, problem: null },
    ledger: { launches, adopted: {}, snoozes: [], automation: [] },
    policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } },
  };
}

const rowOf = (rows: readonly Row[], key: string): Row => {
  const row = rows.find((r) => r.key === key);
  if (row === undefined) throw new Error(`no row ${key}`);
  return row;
};

describe('a pending question on a closed story', () => {
  it('reads closed, not needs-you', () => {
    const key = `story:${REPO}#1`;
    const id = threadIdFor(key, 'u1');
    const { rows } = deriveRows(sources([closed(1)], [thread(id, { openUserInput: 'wait for PR #2466?' })], [launch(key)]), NOW);
    const row = rowOf(rows, key);
    expect(row.presentation.section).not.toBe('needs-you');
    expect(row.state.kind === 'idle' && row.state.facts.kind).toBe('closed');
  });

  it('reads closed for a story closed as a duplicate (Dropped)', () => {
    const key = `story:${REPO}#1`;
    const id = threadIdFor(key, 'u1');
    const { rows } = deriveRows(sources([closed(1, { stateReason: 'NOT_PLANNED' })], [thread(id, { openUserInput: 'when to build?' })], [launch(key)]), NOW);
    const row = rowOf(rows, key);
    expect(row.state.kind === 'idle' && row.state.facts.kind === 'closed' && row.state.facts.how).toBe('dropped');
  });

  it('keeps an open story with a pending question needs-you', () => {
    const key = `story:${REPO}#1`;
    const id = threadIdFor(key, 'u1');
    const { rows } = deriveRows(sources([issue(1)], [thread(id, { openUserInput: 'which one?' })], [launch(key)]), NOW);
    expect(rowOf(rows, key).presentation.section).toBe('needs-you');
  });
});
