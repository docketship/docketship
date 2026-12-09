// A long-closed issue with no thread, launch, snooze or retry keeps its row without hashing its inputs again (perf/derive-skips-settled-done-rows).
import { describe, expect, it } from 'vitest';
import { createRowCache, deriveRows } from '../../../src/core/derive.js';
import { DEFAULT_REPO_POLICY, type IssueFacts, type LaunchRecord, type Sources, type ThreadFacts } from '../../../src/core/model.js';
import { threadIdFor } from '../../../src/core/work.js';

const NOW = new Date('2026-11-08T12:00:00.000Z');
const REPO = 'acme/app';
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const iso = (offsetMs: number): string => new Date(NOW.getTime() + offsetMs).toISOString();

function issue(number: number, over: Partial<IssueFacts> = {}): IssueFacts {
  return {
    key: `story:${REPO}#${number}`,
    repo: REPO,
    number,
    kind: 'story',
    title: `Story ${number}`,
    url: `https://github.com/${REPO}/issues/${number}`,
    state: 'open',
    stateReason: null,
    createdAt: iso(-40 * DAY),
    updatedAt: iso(-1 * DAY),
    closedAt: null,
    labels: [],
    marker: null,
    blockedBy: [],
    markerRefs: [],
    hasDoneWhen: true,
    lint: [],
    parked: [],
    questions: [],
    reviewItems: [],
    children: [],
    epic: null,
    dataFindings: [],
    closingPrs: [],
    ...over,
  };
}

/** Closed 30 days ago, outside the 14-day window. */
const settled = (number: number, over: Partial<IssueFacts> = {}): IssueFacts =>
  issue(number, { state: 'closed', stateReason: 'COMPLETED', closedAt: iso(-30 * DAY), updatedAt: iso(-30 * DAY), ...over });

const closedEpic = (number: number, over: Partial<IssueFacts> = {}): IssueFacts =>
  settled(number, { kind: 'epic', key: `epic:${REPO}#${number}`, children: [{ ref: `${REPO}#${number + 1000}`, state: 'closed' }], epicChildren: { problems: [] }, ...over });

function sources(issues: IssueFacts[], over: { threads?: ThreadFacts[]; launches?: LaunchRecord[]; problem?: Sources['t3']['problem']; policy?: Partial<typeof DEFAULT_REPO_POLICY> } = {}): Sources {
  return {
    github: { issues, prs: [], envs: [], problem: null },
    t3: { threads: over.threads ?? [], problem: over.problem ?? null },
    ledger: { launches: over.launches ?? [], adopted: {}, snoozes: [], automation: [] },
    policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...over.policy } } },
  };
}

const closedWorld = (): IssueFacts[] => [...Array.from({ length: 200 }, (_, i) => settled(i + 1)), ...Array.from({ length: 5 }, (_, i) => closedEpic(500 + i)), issue(900), issue(901)];

describe('a settled closed issue skips hashing', () => {
  it('hashes and recomputes only the changed row when one closed issue changes between two derives', () => {
    const cache = createRowCache();
    deriveRows(sources(closedWorld()), NOW, cache);
    expect(cache.recomputed).toHaveLength(207);

    // The unchanged derive hashes the two open issues only.
    deriveRows(sources(closedWorld()), NOW, cache);
    expect(cache.recomputed).toEqual([]);
    expect([...cache.hashed].sort()).toEqual([`story:${REPO}#900`, `story:${REPO}#901`]);

    const changed = closedWorld().map((i) => (i.number === 7 ? { ...i, title: 'Story 7 renamed', updatedAt: iso(-1 * MIN) } : i));
    const { rows } = deriveRows(sources(changed), NOW, cache);
    expect(cache.recomputed).toEqual([`story:${REPO}#7`]);
    expect(cache.hashed).toContain(`story:${REPO}#7`);
    expect(cache.hashed).toHaveLength(3);
    expect(rows.find((r) => r.key === `story:${REPO}#7`)?.title).toBe('Story 7 renamed');
  });

  it('returns the same rows as an uncached derive', () => {
    const cache = createRowCache();
    deriveRows(sources(closedWorld()), NOW, cache);
    expect(deriveRows(sources(closedWorld()), NOW, cache)).toEqual(deriveRows(sources(closedWorld()), NOW));
  });

  it('hashes an issue closed inside the window', () => {
    const recent = (): IssueFacts[] => [settled(1, { closedAt: iso(-2 * DAY), updatedAt: iso(-2 * DAY) })];
    const cache = createRowCache();
    deriveRows(sources(recent()), NOW, cache);
    deriveRows(sources(recent()), NOW, cache);
    expect(cache.hashed).toEqual([`story:${REPO}#1`]);
  });

  it('hashes a closed issue that has a thread or a launch', () => {
    const key = `story:${REPO}#1`;
    const id = threadIdFor(key, 'u1');
    const withThread = (): Sources =>
      sources([settled(1)], {
        threads: [{ threadId: id, createdAt: iso(-40 * DAY), updatedAt: iso(-30 * DAY), settledAt: iso(-30 * DAY), archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null, relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [], messages: [], openUserInput: null, subagents: [] }],
        launches: [{ threadId: id, subjectKey: key, kind: 'start', commandId: 'c1', attempts: 1, branch: null, createdAt: iso(-40 * DAY), attemptedAt: iso(-40 * DAY), sentAt: null, step: 'worktree', errorCode: null, errorText: null, dismissedAt: null }],
      });
    const cache = createRowCache();
    deriveRows(withThread(), NOW, cache);
    deriveRows(withThread(), NOW, cache);
    expect(cache.hashed).toEqual([key]);
  });
});

const DOWN: Sources['t3']['problem'] = { kind: 'network' };

describe('a settled closed row equals the uncached row after any single input changes', () => {
  const base = (): IssueFacts[] => [settled(1), closedEpic(2)];
  const mutations: Array<[string, (i: IssueFacts) => IssueFacts]> = [
    ['title', (i) => ({ ...i, title: 'renamed' })],
    ['url', (i) => ({ ...i, url: 'https://example.test/x' })],
    ['stateReason', (i) => ({ ...i, stateReason: 'NOT_PLANNED' })],
    ['marker dropped', (i) => ({ ...i, marker: { status: 'dropped', rawStatus: 'dropped', reason: null, until: null, confirmedAt: null } })],
    ['marker blocked', (i) => ({ ...i, marker: { status: 'blocked', rawStatus: 'blocked', reason: 'r', until: null, confirmedAt: null } })],
    ['reopened', (i) => ({ ...i, state: 'open', closedAt: null, stateReason: null })],
    ['closed inside the window', (i) => ({ ...i, closedAt: iso(-1 * DAY) })],
    ['labels', (i) => ({ ...i, labels: ['on-hold', 'proposed', 'needs-decision'] })],
    ['review items', (i) => ({ ...i, reviewItems: [{ text: 'James: check it', referencePath: null }] })],
    ['children', (i) => ({ ...i, children: [{ ref: `${REPO}#77`, state: 'open' }] })],
    ['epic parent', (i) => ({ ...i, epic: `epic:${REPO}#2` })],
    ['blockedBy', (i) => ({ ...i, blockedBy: [{ ref: `${REPO}#77`, state: 'open' }] })],
    ['createdAt inside the new window', (i) => ({ ...i, createdAt: iso(-1 * MIN) })],
    ['parked', (i) => ({ ...i, parked: ['why'], labels: ['needs-decision'] })],
    ['updatedAt', (i) => ({ ...i, updatedAt: iso(-1 * MIN) })],
  ];

  for (const [name, mutate] of mutations) {
    it(`after ${name}`, () => {
      const cache = createRowCache();
      deriveRows(sources(base()), NOW, cache);
      deriveRows(sources(base()), NOW, cache);
      const next = base().map(mutate);
      expect(deriveRows(sources(next), NOW, cache)).toEqual(deriveRows(sources(next), NOW));
    });
  }

  it('after the repo policy changes', () => {
    const cache = createRowCache();
    deriveRows(sources(base()), NOW, cache);
    deriveRows(sources(base()), NOW, cache);
    const policy = { staleAfterMs: 1, stallLimitMs: 1 };
    expect(deriveRows(sources(base(), { policy }), NOW, cache)).toEqual(deriveRows(sources(base(), { policy }), NOW));
  });

  it('after the T3 read fails', () => {
    const cache = createRowCache();
    deriveRows(sources(base()), NOW, cache);
    deriveRows(sources(base()), NOW, cache);
    expect(deriveRows(sources(base(), { problem: DOWN }), NOW, cache)).toEqual(deriveRows(sources(base(), { problem: DOWN }), NOW));
  });

  it('after the clock moves a year', () => {
    const cache = createRowCache();
    deriveRows(sources(base()), NOW, cache);
    const later = new Date(NOW.getTime() + 365 * DAY);
    expect(deriveRows(sources(base()), later, cache)).toEqual(deriveRows(sources(base()), later));
  });
});

// docketship#4512: the hub parks the closed story first and writes the `escalated` record after, so a long-closed story parked with a post-merge question must not keep a cached Done row.
describe('a long-closed story parked with a post-merge question', () => {
  const SHA = 'abc1234';
  const bullet = `Should a thread find why the post-merge check of ${REPO}#50 did not pass, and fix it? At merge commit \`${SHA}\` it ended with 3 failed runs; the merge stays and the story is not reopened.`;
  const parkedStory = (): IssueFacts => settled(7, { labels: ['needs-decision'], closedAsks: [bullet] });
  const withRecords = (automation: Sources['ledger']['automation']): Sources => ({ ...sources([parkedStory()]), ledger: { launches: [], adopted: {}, snoozes: [], automation } });

  it('reads needs-you once the escalated record lands, though the issue did not change', () => {
    const cache = createRowCache();
    const before = deriveRows(withRecords([]), NOW, cache);
    expect(before.rows.find((r) => r.key === `story:${REPO}#7`)?.presentation.section).toBe('done');
    const escalated = [{ threadId: `pr:${REPO}#50`, rule: 'post-merge' as const, key: SHA, value: 'escalated', at: iso(-MIN) }];
    const after = deriveRows(withRecords(escalated), NOW, cache);
    expect(after.rows.find((r) => r.key === `story:${REPO}#7`)?.presentation.section).toBe('needs-you');
  });
});
