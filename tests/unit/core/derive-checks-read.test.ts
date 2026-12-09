// #2095: a derive reads each thread's messages once for the PRs they name, not once per PR.
import { describe, expect, it } from 'vitest';
import { deriveRows } from '../../../src/core/derive.js';
import { DEFAULT_REPO_POLICY, type IssueFacts, type MessageFacts, type PrSnapshot, type Sources, type ThreadFacts } from '../../../src/core/model.js';
import { issueFacts } from '../../helpers/core-row-source.js';

const NOW = new Date('2026-11-04T12:00:00.000Z');
const REPO = 'o/r';
const MIN = 60_000;
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();

const snapshot = (number: number): PrSnapshot => ({
  key: `pr:${REPO}#${number}`, repo: REPO, number, title: 'pr', url: `https://github.com/${REPO}/pull/${number}`, isDraft: false, checks: 'pending', mergeable: 'MERGEABLE',
  reviewDecision: null, headRef: `b${number}`, baseRef: 'develop', headSha: `sha${number}`, labels: [], createdAt: ago(60 * MIN), body: '', files: [], filesTruncated: false, closes: [], reviewedSha: null,
});

/** Counts every call that walks a message array: the Array methods and the iterator. */
function counted(messages: MessageFacts[], tally: { walks: number }): MessageFacts[] {
  const walkers = new Set<string | symbol>(['filter', 'flatMap', 'some', 'find', 'map', 'reduce', 'forEach', 'every', 'findLast', 'findIndex', 'indexOf', 'includes', 'slice', Symbol.iterator]);
  return new Proxy(messages, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value === 'function' && walkers.has(prop)) return (...args: unknown[]) => { tally.walks += 1; return value.apply(receiver, args) };
      return value;
    },
  });
}

function build(threadCount: number, prCount: number, tally: { walks: number }): Sources {
  const threads: ThreadFacts[] = [];
  const issues: IssueFacts[] = [];
  const adopted: Record<string, string> = {};
  for (let i = 0; i < threadCount; i++) {
    const threadId = `t${i}`;
    const messages: MessageFacts[] = [
      { id: `u${i}`, role: 'user', createdAt: ago(400 * MIN), text: `see #${i + 1}`, streaming: false, createdBy: null },
      { id: `a${i}`, role: 'assistant', createdAt: ago(200 * MIN), text: `checked #${(i % prCount) + 1} and https://github.com/${REPO}/pull/${((i + 3) % prCount) + 1}`, streaming: false, createdBy: null },
    ];
    threads.push({
      threadId, createdAt: ago(500 * MIN), updatedAt: ago(2 * MIN), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null,
      relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [{ status: 'completed', ordinal: 1, requestedAt: ago(300 * MIN), runId: null }],
      messages: counted(messages, tally), openUserInput: null, subagents: [],
    });
    issues.push(issueFacts(REPO, i + 1));
    adopted[threadId] = `story:${REPO}#${i + 1}`;
  }
  return {
    github: { issues, prs: Array.from({ length: prCount }, (_, i) => snapshot(i + 1)), envs: [], problem: null },
    t3: { threads, problem: null },
    ledger: { launches: [], adopted, snoozes: [], automation: [] },
    policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } },
  };
}

describe('checksRead reads thread messages once per derive (#2095)', () => {
  it('walks the messages the same number of times for 5 PRs and 100 PRs', () => {
    const small = { walks: 0 };
    const large = { walks: 0 };
    deriveRows(build(40, 5, small), NOW);
    deriveRows(build(40, 100, large), NOW);
    expect(small.walks).toBeGreaterThan(0);
    expect(large.walks).toBe(small.walks);
  });
});
