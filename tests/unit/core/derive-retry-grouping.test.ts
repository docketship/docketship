import { describe, expect, it, vi } from 'vitest';

// docketship#1876: a derive groups the `retry` records by subject once, not once per issue.
// docketship#2990: the derive does it through the lookup's automation index, so its grouping shows as the number of record reads, not as a call to `retryRecordsBySubject`.
const grouping = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../../../src/core/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/core/retry.js')>();
  return {
    ...actual,
    retryRecordsBySubject: (...args: Parameters<typeof actual.retryRecordsBySubject>) => {
      grouping.calls++;
      return actual.retryRecordsBySubject(...args);
    },
  };
});

import { deriveRows } from '../../../src/core/derive.js';
import { type AutomationRecord, DEFAULT_REPO_POLICY, type IssueFacts, type Sources } from '../../../src/core/model.js';
import { retryRecordsBySubject, retryRecordsOf } from '../../../src/core/retry.js';
import { pickRetries } from '../../../src/launch/autostart.js';

const NOW = new Date('2026-11-04T12:00:00.000Z');
const REPO = 'acme/app';
const iso = (offsetMs: number): string => new Date(NOW.getTime() + offsetMs).toISOString();
const DAY = 24 * 60 * 60_000;
const ISSUES = 1_000;
const RECORDS = 2_465;

const issue = (number: number): IssueFacts => ({
  key: `story:${REPO}#${number}`,
  repo: REPO,
  number,
  kind: 'story',
  title: `Story ${number}`,
  url: `https://github.com/${REPO}/issues/${number}`,
  state: 'open',
  stateReason: null,
  createdAt: iso(-10 * DAY),
  updatedAt: iso(-DAY),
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
});

/** 2,465 records over 1,000 issues: every third is a `retry` record, the rest are `nudge` records on the same keys. */
const records = (): AutomationRecord[] =>
  Array.from({ length: RECORDS }, (_, i) => ({
    threadId: `thread-${i}`,
    rule: i % 3 === 0 ? 'retry' : 'nudge',
    key: `story:${REPO}#${(i % ISSUES) + 1}`,
    value: null,
    at: iso(-i * 1_000),
  }));

const sources = (): Sources => ({
  github: { issues: Array.from({ length: ISSUES }, (_, i) => issue(i + 1)), prs: [], envs: [], problem: null },
  t3: { threads: [], problem: null },
  ledger: { launches: [], adopted: {}, snoozes: [], automation: records() },
  policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } },
});

describe('retry records grouped by subject (docketship#1876)', () => {
  it('a derive over 1,000 issues and 2,465 automation records reads each record a few times, not once per issue', () => {
    let reads = 0;
    const src = sources();
    src.ledger.automation = src.ledger.automation.map(
      (record) =>
        new Proxy(record, {
          get: (target, key, receiver) => {
            reads++;
            return Reflect.get(target, key, receiver) as unknown;
          },
        }),
    );
    const derived = deriveRows(src, NOW);
    expect(derived.rows.filter((r) => r.kind === 'story')).toHaveLength(ISSUES);
    // One walk to index, then each issue reads its own records; a filter per issue would read 1,000 x 2,465.
    expect(reads).toBeLessThan(RECORDS * 20);
  });

  it('pickRetries over the derived story rows groups the retry records once', () => {
    const src = sources();
    const { rows } = deriveRows(src, NOW);
    grouping.calls = 0;
    pickRetries({ rows, issues: src.github.issues, maxThreads: 4, queued: () => false, policyOf: () => undefined, automation: src.ledger.automation, slotBudget: 4, now: NOW });
    expect(grouping.calls).toBe(1);
  });

  it('holds, for each subject, the records retryRecordsOf returns, in ledger order', () => {
    const all = records();
    const grouped = retryRecordsBySubject(all);
    for (let n = 1; n <= ISSUES; n++) {
      const key = `story:${REPO}#${n}`;
      expect(grouped.get(key) ?? []).toEqual(retryRecordsOf(all, key));
    }
    expect(grouped.has('story:acme/app#500')).toBe(false);
  });
});
