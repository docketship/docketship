// docketship#5276: a `standing` issue (the audit digest) never closes, so the stale clock must not ask for a reconfirm thread.
import { describe, expect, it } from 'vitest';
import { deriveRows } from '../../../src/core/derive.js';
import { DEFAULT_REPO_POLICY, type IssueFacts, type Sources } from '../../../src/core/model.js';

const NOW = new Date('2026-12-03T12:00:00.000Z');
const REPO = 'acme/app';
const DAY = 24 * 60 * 60_000;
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
    createdAt: iso(-60 * DAY),
    updatedAt: iso(-1 * DAY),
    closedAt: null,
    labels: [],
    marker: { status: 'ready', rawStatus: 'ready', reason: null, until: null, confirmedAt: iso(-34 * DAY) },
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

function sources(issues: IssueFacts[]): Sources {
  return {
    github: { issues, prs: [], envs: [], problem: null },
    t3: { threads: [], problem: null },
    ledger: { launches: [], adopted: {}, snoozes: [], automation: [] },
    policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, staleAfterMs: 3 * DAY } } },
  };
}

describe('a standing issue past stale_after', () => {
  it('reads ready, and the same issue without the label reads stale', () => {
    const { rows } = deriveRows(sources([issue(900, { labels: ['standing'] }), issue(901)]), NOW);
    const standing = rows.find((r) => r.key === `story:${REPO}#900`);
    const plain = rows.find((r) => r.key === `story:${REPO}#901`);
    expect(plain?.annotations.stale).toEqual({ since: iso(-34 * DAY) });
    expect(standing?.annotations.stale).toBeNull();
    expect(standing?.state).toEqual(plain?.state);
  });

  it('sets no stale timer for the standing issue', () => {
    const { nextChangeAt } = deriveRows(sources([issue(900, { labels: ['standing'], marker: { status: 'ready', rawStatus: 'ready', reason: null, until: null, confirmedAt: iso(-1 * DAY) } })]), NOW);
    expect(nextChangeAt).toBeNull();
  });
});
