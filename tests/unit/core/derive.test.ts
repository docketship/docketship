import { describe, expect, it } from 'vitest';
import { createRowCache, deriveRows } from '../../../src/core/derive.js';
import { admit } from '../../../src/core/admit.js';
import { due, explainDue } from '../../../src/core/automation.js';
import {
  type AutomationRecord,
  DEFAULT_BUDGETS,
  type BranchSnapshot,
  DEFAULT_REPO_POLICY,
  type EnvSnapshot,
  type IssueFacts,
  type LaunchRecord,
  type PrSnapshot,
  type RepoPolicy,
  type SnoozeRecord,
  type Sources,
  type ThreadFacts,
  UNDELIVERED_WAKE_REASON,
} from '../../../src/core/model.js';
import { threadIdFor } from '../../../src/core/work.js';
import { pickAutostarts } from '../../helpers/pick-autostarts.js';

const NOW = new Date('2026-10-09T12:00:00.000Z');
const REPO = 'acme/app';
const iso = (offsetMs: number): string => new Date(NOW.getTime() + offsetMs).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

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
    createdAt: iso(-10 * DAY),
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

function pr(number: number, over: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    key: `pr:${REPO}#${number}`,
    repo: REPO,
    number,
    title: `PR ${number}`,
    url: `https://github.com/${REPO}/pull/${number}`,
    isDraft: false,
    checks: 'success',
    mergeable: 'MERGEABLE',
    reviewDecision: null,
    headRef: `feature/${number}`,
    baseRef: 'develop',
    headSha: 'a'.repeat(40),
    labels: [],
    createdAt: iso(-2 * HOUR),
    body: '',
    files: [],
    filesTruncated: false,
    closes: [],
    reviewedSha: null,
    ...over,
  };
}

function thread(threadId: string, over: Partial<ThreadFacts> = {}): ThreadFacts {
  return {
    threadId,
    createdAt: iso(-20 * MIN),
    updatedAt: iso(-1 * MIN),
    settledAt: null,
    archivedAt: null,
    deletedAt: null,
    lastVisitedAt: null,
    branch: null,
    relationshipToParent: null,
    parentThreadId: null,
    pullRequests: [],
    runs: [{ status: 'running', ordinal: 1, requestedAt: iso(-20 * MIN), runId: null }],
    messages: [{ id: 'm1', role: 'assistant', createdAt: iso(-2 * MIN), text: 'working\nGOAL: the tests pass', streaming: false, createdBy: null }],
    openUserInput: null,
    subagents: [],
    ...over,
  };
}

function launch(subjectKey: string, over: Partial<LaunchRecord> = {}): LaunchRecord {
  return {
    threadId: threadIdFor(subjectKey, 'u1'),
    subjectKey,
    kind: 'start',
    commandId: 'c1',
    attempts: 1,
    branch: null,
    createdAt: iso(-20 * MIN),
    attemptedAt: iso(-20 * MIN),
    sentAt: null,
    step: 'worktree',
    errorCode: null,
    errorText: null,
    dismissedAt: null,
    ...over,
  };
}

function sources(over: { issues?: IssueFacts[]; prs?: PrSnapshot[]; envs?: EnvSnapshot[]; branches?: BranchSnapshot[]; threads?: ThreadFacts[]; launches?: LaunchRecord[]; snoozes?: SnoozeRecord[]; automation?: AutomationRecord[]; policy?: Partial<RepoPolicy> } = {}): Sources {
  return {
    github: { issues: over.issues ?? [], prs: over.prs ?? [], envs: over.envs ?? [], ...(over.branches === undefined ? {} : { branches: over.branches }), problem: null },
    t3: { threads: over.threads ?? [], problem: null },
    ledger: { launches: over.launches ?? [], adopted: {}, snoozes: over.snoozes ?? [], automation: over.automation ?? [] },
    policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...over.policy } } },
  };
}

const byKey = (rows: ReturnType<typeof deriveRows>['rows'], key: string) => {
  const row = rows.find((r) => r.key === key);
  if (row === undefined) throw new Error(`no row ${key}`);
  return row;
};

describe('a story marked active whose settled thread ended done (#493)', () => {
  const ACTIVE = { status: 'active' as const, rawStatus: 'active', reason: null, until: null, confirmedAt: null };
  const BANNER = '____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________';
  const KEY = `story:${REPO}#493`;
  const settled = (text: string): ThreadFacts =>
    thread(threadIdFor(KEY, 'u1'), {
      settledAt: iso(-5 * MIN),
      runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-20 * MIN), runId: null }],
      messages: [{ id: 'm9', role: 'assistant', createdAt: iso(-6 * MIN), text, streaming: false, createdBy: null }],
    });
  const opsOf = (threads: ThreadFacts[], launches: LaunchRecord[] = [launch(KEY)]): string[] =>
    byKey(deriveRows(sources({ issues: [issue(493, { marker: ACTIVE })], threads, launches }), NOW).rows, KEY).presentation.actions.map((a) => a.op);

  it('offers Close and not Start when the last message carries the settle banner', () => {
    const row = byKey(deriveRows(sources({ issues: [issue(493, { marker: ACTIVE })], threads: [settled(`Both Done-when items hold; no PR was needed.\n${BANNER}`)], launches: [launch(KEY)] }), NOW).rows, KEY);
    expect(row.presentation).toMatchObject({ section: 'needs-you', label: 'Thread says done' });
    expect(row.presentation.actions.map((a) => a.op)).toEqual(['thread-on-this', 'discuss', 'open-issue', 'close']);
  });

  it('keeps offering Start when the settled thread did not say it was done', () => {
    expect(opsOf([settled('I stopped here.')])).toContain('start');
  });

  it('keeps offering Start when no thread ever ran', () => {
    expect(opsOf([], [])).toContain('start');
  });
});

describe('an open story that is not marked active whose settled thread ended done (docketship#1688)', () => {
  const BANNER = '____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________';
  const KEY = `story:${REPO}#1688`;
  const settledDone = (): ThreadFacts =>
    thread(threadIdFor(KEY, 'u1'), {
      createdAt: iso(-30 * MIN),
      settledAt: iso(-5 * MIN),
      runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-30 * MIN), runId: null }],
      messages: [{ id: 'm9', role: 'assistant', createdAt: iso(-6 * MIN), text: `Both Done-when items hold.\n${BANNER}`, streaming: false, createdBy: null }],
    });
  const derived = (over: Parameters<typeof sources>[0]) => deriveRows(sources({ issues: [issue(1688)], ...over }), NOW).rows;
  const pick = (rows: ReturnType<typeof derived>) =>
    pickAutostarts({ rows, issues: [issue(1688)], policyOf: () => ({ autostart: { max: 3, labels: [] } }), maxThreads: 4, queued: () => false, now: NOW });

  it('reads done-claimed in Needs you, and autostart does not pick it', () => {
    const rows = derived({ threads: [settledDone()], launches: [launch(KEY, { createdAt: iso(-31 * MIN) })] });
    const row = byKey(rows, KEY);
    expect(row.state.facts).toMatchObject({ kind: 'needs-owner', need: 'done-claimed' });
    expect(row.presentation).toMatchObject({ section: 'needs-you', label: 'Thread says done' });
    expect(pick(rows)).toEqual([]);
  });

  it('reads ready again, and autostart picks it, with no done claim in the thread', () => {
    const quiet = settledDone();
    quiet.messages = [{ ...quiet.messages[0]!, text: 'I stopped here.' }];
    const rows = derived({ threads: [quiet], launches: [launch(KEY, { createdAt: iso(-31 * MIN) })] });
    expect(byKey(rows, KEY).state.facts).toEqual({ kind: 'ready' });
    expect(pick(rows)).toEqual([KEY]);
  });

  it('reads as it does today once James starts the story again (a newer launch)', () => {
    const rows = derived({ threads: [settledDone()], launches: [launch(KEY, { createdAt: iso(-31 * MIN) }), launch(KEY, { threadId: threadIdFor(KEY, 'u2'), createdAt: iso(-MIN), dismissedAt: iso(-MIN) })] });
    expect(byKey(rows, KEY).state.facts).toEqual({ kind: 'ready' });
  });

  it('reads as it does today once a newer thread exists', () => {
    const newer = thread(threadIdFor(KEY, 'u2'), { createdAt: iso(-MIN), runs: [{ status: 'running', ordinal: 1, requestedAt: iso(-MIN), runId: null }], messages: [{ id: 'n1', role: 'assistant', createdAt: iso(-MIN), text: 'working', streaming: false, createdBy: null }] });
    const row = byKey(derived({ threads: [settledDone(), newer], launches: [launch(KEY, { createdAt: iso(-31 * MIN) })] }), KEY);
    expect(row.state.kind).toBe('busy');
    expect(row.state.facts).toEqual({ kind: 'ready' });
  });

  it('leaves a closed story closed', () => {
    const rows = derived({ issues: [issue(1688, { state: 'closed', stateReason: 'completed', closedAt: iso(-MIN) })], threads: [settledDone()], launches: [launch(KEY, { createdAt: iso(-31 * MIN) })] });
    expect(byKey(rows, KEY).state.facts.kind).toBe('closed');
  });
});

describe('deriveRows', () => {
  it('returns equal rows for equal input, whatever the order of the arrays', () => {
    const a = sources({ issues: [issue(1), issue(2, { labels: ['on-hold'] }), issue(3)], prs: [pr(10, { closes: [`story:${REPO}#3`] })] });
    const b = sources({ issues: [issue(3), issue(2, { labels: ['on-hold'] }), issue(1)], prs: [pr(10, { closes: [`story:${REPO}#3`] })] });
    const first = deriveRows(a, NOW);
    expect(deriveRows(a, NOW)).toEqual(first);
    expect(deriveRows(b, NOW)).toEqual(first);
  });

  it('puts a story with a launched thread in running and keeps closed work visible', () => {
    const key = `story:${REPO}#1`;
    const id = threadIdFor(key, 'u1');
    const { rows } = deriveRows(sources({ issues: [issue(1)], threads: [thread(id)], launches: [launch(key)] }), NOW);
    const row = byKey(rows, key);
    expect(row.presentation.section).toBe('running');
    expect(row.state.kind).toBe('busy');
  });

  it('hands a PR row the work of the story it closes while that story is busy', () => {
    const storyKey = `story:${REPO}#1`;
    const id = threadIdFor(storyKey, 'u1');
    const { rows } = deriveRows(sources({ issues: [issue(1)], prs: [pr(10, { closes: [storyKey] })], threads: [thread(id)], launches: [launch(storyKey)] }), NOW);
    expect(byKey(rows, `pr:${REPO}#10`).state.kind).toBe('busy');
  });

  it('hides a PR row titled "Release vX.Y.Z" and keeps an ordinary PR row', () => {
    const { rows } = deriveRows(sources({ prs: [pr(10, { title: '🚀 Release v0.22.0 to main' }), pr(11, { title: 'Release v1.0.0' }), pr(12, { title: 'fix: release notes' })] }), NOW);
    expect(byKey(rows, `pr:${REPO}#10`).hidden).toBe(true);
    expect(byKey(rows, `pr:${REPO}#11`).hidden).toBe(true);
    expect(byKey(rows, `pr:${REPO}#12`).hidden).toBe(false);
  });

  it('hides a waiting story row whose PR has its own row', () => {
    const storyKey = `story:${REPO}#1`;
    const { rows } = deriveRows(sources({ issues: [issue(1, { closingPrs: [{ repo: REPO, number: 10, url: 'u' }] })], prs: [pr(10, { closes: [storyKey], checks: 'pending' })] }), NOW);
    expect(byKey(rows, storyKey).hidden).toBe(true);
    expect(byKey(rows, `pr:${REPO}#10`).hidden).toBe(false);
  });

  it('keeps a waiting story row that belongs to an epic, because the epic group and its dependency chain read from the story row', () => {
    const storyKey = `story:${REPO}#1`;
    const { rows } = deriveRows(
      sources({ issues: [issue(1, { epic: `epic:${REPO}#100`, closingPrs: [{ repo: REPO, number: 10, url: 'u' }] })], prs: [pr(10, { closes: [storyKey], checks: 'pending' })] }),
      NOW,
    );
    expect(byKey(rows, storyKey).hidden).toBe(false);
    expect(byKey(rows, `pr:${REPO}#10`).hidden).toBe(false);
  });

  it('moves a ready story to snoozed while its snooze holds, and wakes it when the facts change', () => {
    const key = `story:${REPO}#1`;
    const snooze: SnoozeRecord = { subjectKey: key, until: iso(2 * DAY), fingerprint: 'ready' };
    expect(byKey(deriveRows(sources({ issues: [issue(1)], snoozes: [snooze] }), NOW).rows, key).presentation.section).toBe('snoozed');
    const woken = deriveRows(sources({ issues: [issue(1, { labels: ['on-hold'] })], snoozes: [snooze] }), NOW);
    expect(byKey(woken.rows, key).presentation.section).toBe('held');
  });

  it('a snoozed story filed in the last 24 hours is not new', () => {
    const key = `story:${REPO}#1`;
    const snooze: SnoozeRecord = { subjectKey: key, until: iso(2 * DAY), fingerprint: 'ready' };
    const fresh = issue(1, { createdAt: iso(-1 * HOUR) });
    expect(byKey(deriveRows(sources({ issues: [fresh] }), NOW).rows, key).annotations.new).toBe(true);
    expect(byKey(deriveRows(sources({ issues: [fresh], snoozes: [snooze] }), NOW).rows, key).annotations.new).toBe(false);
  });

  it('lists a red environment head and no green ones', () => {
    const { rows } = deriveRows(sources({ envs: [{ key: `env:${REPO}@develop`, repo: REPO, branch: 'develop', sha: 'abc1234def', checks: 'failure' }, { key: `env:${REPO}@main`, repo: REPO, branch: 'main', sha: 'f00', checks: 'success' }] }), NOW);
    expect(rows.map((r) => r.key)).toEqual([`env:${REPO}@develop`]);
  });

  // docketship#425: a pushed branch with no PR reads as its own row.
  describe('a pushed branch with no PR (#425)', () => {
    const branch = (over: Partial<BranchSnapshot> = {}): BranchSnapshot => ({ key: `branch:${REPO}@study/six-folders`, repo: REPO, branch: 'study/six-folders', sha: 'abc1234def', author: 'reviewer-one', lastCommitAt: '2026-10-01T10:00:00Z', ahead: 94, url: `https://github.com/${REPO}/tree/study/six-folders`, ...over });

    it('reads "Branch with no PR: <author>, <N> commits, last push <date>" and offers the branch page on GitHub', () => {
      const row = byKey(deriveRows(sources({ branches: [branch()] }), NOW).rows, `branch:${REPO}@study/six-folders`);
      expect(row).toMatchObject({ kind: 'branch', repo: REPO, url: `https://github.com/${REPO}/tree/study/six-folders` });
      expect(row.presentation.label).toBe('Branch with no PR: reviewer-one, 94 commits, last push 2026-10-01');
      expect(row.presentation.section).toBe('waiting');
      expect(row.presentation.actions.map((a) => a.op)).toEqual(['open-branch']);
      expect(row.presentation.primary).toBe('open-branch');
    });

    it('reads one commit as "1 commit" and an author GitHub has no account for as "unknown author"', () => {
      const row = byKey(deriveRows(sources({ branches: [branch({ ahead: 1, author: null })] }), NOW).rows, `branch:${REPO}@study/six-folders`);
      expect(row.presentation.label).toBe('Branch with no PR: unknown author, 1 commit, last push 2026-10-01');
    });

    it('lists a branch whose last commit is 179 days old and omits one whose last commit is 181 days old', () => {
      const young = deriveRows(sources({ branches: [branch({ lastCommitAt: iso(-179 * DAY) })] }), NOW).rows;
      const old = deriveRows(sources({ branches: [branch({ lastCommitAt: iso(-181 * DAY) })] }), NOW).rows;
      expect(young.map((r) => r.key)).toEqual([`branch:${REPO}@study/six-folders`]);
      expect(old).toEqual([]);
    });

    it('derives the same rows for a snapshot with no branches field', () => {
      expect(deriveRows(sources(), NOW).rows).toEqual([]);
    });
  });

  it('reads work as unknown when T3 cannot be read, so no launch action is offered', () => {
    const s = sources({ issues: [issue(1)] });
    s.t3 = { threads: [], problem: { kind: 't3-db-missing' } };
    const row = byKey(deriveRows(s, NOW).rows, `story:${REPO}#1`);
    expect(row.state).toMatchObject({ kind: 'idle', t3: 'unknown', t3Why: { kind: 't3-db-missing' } });
    expect(row.presentation.label).toContain('T3 database not found');
    expect(row.presentation.actions.map((a) => a.op)).not.toContain('start');
  });
});

describe('#896: a remote environment is unreachable', () => {
  const down = { threads: [], problem: null, environments: [{ id: 'beta', label: 'Beta', problem: { kind: 'network' as const } }] };
  it('reads an overdue unlisted launch on that environment as unknown, not failed, so no retry or Start new is offered', () => {
    const key = `story:${REPO}#1`;
    const s = sources({ issues: [issue(1)], launches: [launch(key, { createdAt: iso(-60 * MIN), attemptedAt: iso(-60 * MIN), environmentId: 'beta' })] });
    expect(byKey(deriveRows(s, NOW).rows, key).state).toMatchObject({ kind: 'busy', work: { kind: 'failed', why: 'not-listed' } });
    s.t3 = down;
    const row = byKey(deriveRows(s, NOW).rows, key);
    expect(row.state).toMatchObject({ kind: 'idle', t3: 'unknown' });
    expect(row.presentation.actions.map((a) => a.op)).not.toContain('start');
  });

  it('still reads an overdue unlisted local launch as failed', () => {
    const key = `story:${REPO}#2`;
    const s = sources({ issues: [issue(2)], launches: [launch(key, { createdAt: iso(-60 * MIN), attemptedAt: iso(-60 * MIN) })] });
    s.t3 = down;
    expect(byKey(deriveRows(s, NOW).rows, key).state).toMatchObject({ kind: 'busy', work: { kind: 'failed', why: 'not-listed' } });
  });
});

describe('#1311: a silent ending on a remote thread', () => {
  const KEY = `story:${REPO}#9`;
  const silent = (over: Partial<ThreadFacts>): ThreadFacts =>
    thread(threadIdFor(KEY, 'u1'), {
      runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-20 * MIN), runId: null }],
      messages: [{ id: 'm1', role: 'assistant', createdAt: iso(-6 * MIN), text: 'Done for now.', streaming: false, createdBy: null }],
      ...over,
    });
  const state = (t: ThreadFacts, launches: ReturnType<typeof launch>[]) => byKey(deriveRows(sources({ issues: [issue(9)], threads: [t], launches }), NOW).rows, KEY).state;

  it('reads missing when the thread is on a remote environment and no launch record here names it', () => {
    expect(state(silent({ environmentId: 'beta' }), [])).toMatchObject({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'missing' } } });
  });

  it('reads silent when this bridge launched the remote thread', () => {
    expect(state(silent({ environmentId: 'beta' }), [launch(KEY, { threadId: threadIdFor(KEY, 'u1') })])).toMatchObject({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'silent' } } });
  });
});

describe('WAITING ON MERGE against the blocked_by links of the story (reqts/thread-endings.md)', () => {
  const KEY = `story:${REPO}#7`;
  const ended = (text: string, key = KEY): ThreadFacts =>
    thread(threadIdFor(key, 'u1'), {
      runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-20 * MIN), runId: null }],
      messages: [{ id: 'm1', role: 'assistant', createdAt: iso(-6 * MIN), text, streaming: false, createdBy: null }],
    });
  const rowFor = (blockedBy: IssueFacts['blockedBy']) =>
    byKey(deriveRows(sources({ issues: [issue(7, { blockedBy })], threads: [ended('Parked.\nWAITING ON MERGE #582: the parser story')], launches: [launch(KEY)] }), NOW).rows, KEY);

  it('labels the row blocked and settling when a blocked_by link names the ref', () => {
    expect(rowFor([{ ref: `${REPO}#582`, state: 'open' }]).presentation).toMatchObject({ section: 'waiting', label: 'Blocked on #582, settling' });
  });

  it('labels the row blocked and settling when no blocked_by link names the ref (the marker wakes it)', () => {
    expect(rowFor([]).presentation).toMatchObject({ section: 'waiting', label: 'Blocked on #582, settling' });
  });

  it('labels the row blocked and settling when the ref is an open PR of the repo (a PR cannot be a blocked_by target)', () => {
    const r = byKey(deriveRows(sources({ issues: [issue(7)], prs: [pr(582)], threads: [ended('Parked.\nWAITING ON MERGE #582: the parser PR')], launches: [launch(KEY)] }), NOW).rows, KEY);
    expect(r.presentation).toMatchObject({ section: 'waiting', label: 'Blocked on #582, settling' });
  });

  it('labels a wait on a ref that matches no issue link and no open PR (a merged PR) blocked and settling', () => {
    const r = byKey(deriveRows(sources({ issues: [issue(7)], prs: [pr(583)], threads: [ended('Parked.\nWAITING ON MERGE #582: the parser story')], launches: [launch(KEY)] }), NOW).rows, KEY);
    expect(r.presentation).toMatchObject({ section: 'waiting', label: 'Blocked on #582, settling' });
    expect(r.presentation.need).toBeUndefined();
  });

  it('labels an epic blocked and settling when the ref is one of its own sub-issues', () => {
    const k = `epic:${REPO}#7`;
    const r = byKey(deriveRows(sources({ issues: [issue(7, { key: k, children: [{ ref: `${REPO}#582`, state: 'open' }] })], threads: [ended('Parked.\nWAITING ON #582: the child story', k)], launches: [launch(k)] }), NOW).rows, k);
    expect(r.presentation).toMatchObject({ section: 'waiting', label: 'Blocked on #582, settling' });
  });

  it('labels a story blocked and settling when the ref is its parent epic', () => {
    expect(byKey(deriveRows(sources({ issues: [issue(7, { epic: `epic:${REPO}#582` })], threads: [ended('Parked.\nWAITING ON #582: the epic')], launches: [launch(KEY)] }), NOW).rows, KEY).presentation).toMatchObject({ section: 'waiting', label: 'Blocked on #582, settling' });
  });
});

describe('an autostarted thread that parked its question (#751)', () => {
  const KEY = `story:${REPO}#751`;
  const PARKED = ['Should the cap be 3 or 5?'];
  const parkedThread = (): ThreadFacts =>
    thread(threadIdFor(KEY, 'u1'), {
      runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-20 * MIN), runId: null }],
      messages: [{ id: 'm1', role: 'assistant', createdAt: iso(-6 * MIN), text: 'Wrote the question under ## Parked and labelled the issue.', streaming: false, createdBy: null }],
    });
  const derive = (over: Partial<IssueFacts>) => {
    const t = parkedThread();
    const issues = [issue(751, over)];
    const rows = deriveRows(sources({ issues, threads: [t], launches: [launch(KEY)] }), NOW).rows;
    const actions = due({ rows, bound: new Map([[KEY, [t]]]), allThreads: new Map([[t.threadId, t]]), launches: [launch(KEY)], automation: [], prs: [], issues, budgets: DEFAULT_BUDGETS, now: NOW });
    return { row: byKey(rows, KEY), actions };
  };

  it('classifies a ## Parked bullet plus the needs-decision label as a question and sends no nudge', () => {
    const { row, actions } = derive({ parked: PARKED, labels: ['needs-decision'] });
    expect(row.state).toMatchObject({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'question', text: PARKED[0], parked: true } } });
    expect(row.presentation).toMatchObject({ section: 'needs-you', need: 'answer', label: `Asked: ${PARKED[0]}`, primary: 'open-issue' });
    expect(row.presentation.actions.map((a) => a.op)).toContain('reply');
    expect(actions.filter((a) => a.rule === 'nudge')).toEqual([]);
  });

  it.each([
    ['neither', {}],
    ['a bullet without the label', { parked: PARKED }],
    ['the label without a bullet', { labels: ['needs-decision'] }],
  ])('keeps %s silent and nudged', (_name, over) => {
    const { row, actions } = derive(over);
    expect(row.state).toMatchObject({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'silent' } } });
    expect(actions.filter((a) => a.rule === 'nudge')).toHaveLength(1);
  });
});

describe('deriveRows nextChangeAt', () => {
  const next = (s: Sources): string | null => deriveRows(s, NOW).nextChangeAt;

  it('is null with no timers', () => {
    expect(next(sources({ issues: [issue(1, { createdAt: iso(-10 * DAY) })], policy: { staleAfterMs: 1 } }))).toBeNull();
  });

  it('is the earliest of the timers §5.4 lists', () => {
    const storyKey = `story:${REPO}#1`;
    // launch listed deadline: sentAt + 60 s
    const listed = sources({ issues: [issue(1)], launches: [launch(storyKey, { attemptedAt: iso(-10_000), sentAt: iso(-10_000) })] });
    expect(next(listed)).toBe(iso(50_000));

    // launchThread not sent yet (step 4 still running): the unsent bound, attemptedAt + 5 min
    const unsent = sources({ issues: [issue(1)], launches: [launch(storyKey, { attemptedAt: iso(-10_000) })] });
    expect(next(unsent)).toBe(iso(5 * MIN - 10_000));

    // first-reply deadline: thread created + 10 min, running with no assistant message yet
    const firstReply = sources({
      issues: [issue(1)],
      threads: [thread(threadIdFor(storyKey, 'u1'), { createdAt: iso(-2 * MIN), runs: [{ status: 'running', ordinal: 1, requestedAt: iso(-2 * MIN), runId: null }], messages: [] })],
      launches: [launch(storyKey, { createdAt: iso(-2 * MIN), attemptedAt: iso(-2 * MIN) })],
    });
    expect(next(firstReply)).toBe(iso(8 * MIN));

    // working thread: lastActivityAt + stall_limit (30 min)
    const working = sources({ issues: [issue(1)], threads: [thread(threadIdFor(storyKey, 'u1'))], launches: [launch(storyKey)] });
    expect(next(working)).toBe(iso(-2 * MIN + 30 * MIN));

    // goal missed: listed + 30 min for a start launch whose run has ended with no GOAL: line
    const goal = sources({ issues: [issue(1)], threads: [thread(threadIdFor(storyKey, 'u1'), { createdAt: iso(-25 * MIN), runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-25 * MIN), runId: null }], messages: [{ id: 'm1', role: 'assistant', createdAt: iso(-1 * MIN), text: 'x', streaming: false, createdBy: null }] })], launches: [launch(storyKey)] });
    expect(next(goal)).toBe(iso(5 * MIN));

    // deferred until: the day after `until` at local midnight
    const deferred = sources({ issues: [issue(1, { marker: { status: 'deferred', rawStatus: 'deferred', reason: null, until: '2099-01-02', confirmedAt: null } })], policy: { staleAfterMs: 1000 * DAY } });
    expect(next(deferred)).toBe(new Date(2099, 0, 3).toISOString());

    // snooze until
    const snooze = sources({ issues: [issue(1)], snoozes: [{ subjectKey: storyKey, until: iso(3 * HOUR), fingerprint: 'ready' }], policy: { staleAfterMs: 1000 * DAY } });
    expect(next(snooze)).toBe(iso(3 * HOUR));

    // stale crossing: confirmedAt/createdAt + stale_after
    const stale = sources({ issues: [issue(1, { createdAt: iso(-2 * DAY) })], policy: { staleAfterMs: 3 * DAY } });
    expect(next(stale)).toBe(iso(1 * DAY + 1));

    // new expiry: filed + 24 h
    const fresh = sources({ issues: [issue(1, { createdAt: iso(-1 * HOUR) })], policy: { staleAfterMs: 1000 * DAY } });
    expect(next(fresh)).toBe(iso(23 * HOUR));

    // auto-merge instant: createdAt + window
    const auto = sources({ prs: [pr(10, { createdAt: iso(-1 * HOUR) })], policy: { autoMerge: true, risk: 'low' } });
    expect(next(auto)).toBe(iso(5 * HOUR));
  });

  it('an auto PR with a terminal merge refusal recorded on its head sha reads needs-you with the reason (#1146)', () => {
    const snap = pr(10, { createdAt: iso(-7 * HOUR) });
    const policy = { autoMerge: true, risk: 'low' } as const;
    expect(byKey(deriveRows(sources({ prs: [snap], policy }), NOW).rows, snap.key).presentation.section).not.toBe('needs-you');
    const refused: AutomationRecord = { threadId: snap.key, rule: 'auto-merge', key: snap.headSha, value: '#10 has a merge conflict with develop', at: iso(-1 * MIN), messageId: null };
    const row = byKey(deriveRows(sources({ prs: [snap], policy, automation: [refused] }), NOW).rows, snap.key);
    expect(row.presentation.section).toBe('needs-you');
    expect(row.presentation.label).toContain('#10 has a merge conflict with develop');
    const other: AutomationRecord = { ...refused, key: 'b'.repeat(40) };
    expect(byKey(deriveRows(sources({ prs: [snap], policy, automation: [other] }), NOW).rows, snap.key).presentation.section).not.toBe('needs-you');
  });

  it('an auto PR whose merge failed on red checks reads auto again at that sha while its checks are green, and needs-you after the third failure (#2869)', () => {
    const snap = pr(10, { createdAt: iso(-7 * HOUR) });
    const policy = { autoMerge: true, risk: 'low' } as const;
    const failure = (): AutomationRecord => ({ threadId: snap.key, rule: 'auto-merge', key: snap.headSha, value: '#10 has checks failing', at: iso(-1 * MIN), messageId: null });
    const kind = (automation: AutomationRecord[]) => byKey(deriveRows(sources({ prs: [snap], policy, automation }), NOW).rows, snap.key);
    expect(kind([failure(), failure()]).presentation.section).not.toBe('needs-you');
    const spent = kind([failure(), failure(), failure()]);
    expect(spent.presentation.section).toBe('needs-you');
    expect(spent.presentation.label).toContain('#10 has checks failing');
  });

  it('takes the earliest when several timers exist', () => {
    const storyKey = `story:${REPO}#1`;
    const s = sources({
      issues: [issue(1, { createdAt: iso(-1 * HOUR) }), issue(2, { createdAt: iso(-2 * DAY) })],
      launches: [launch(`story:${REPO}#2`, { attemptedAt: iso(-10_000), sentAt: iso(-10_000) })],
      policy: { staleAfterMs: 3 * DAY },
    });
    void storyKey;
    expect(next(s)).toBe(iso(50_000));
  });
});

describe('admit', () => {
  const key = `story:${REPO}#1`;
  const row = byKey(deriveRows(sources({ issues: [issue(1)] }), NOW).rows, key);

  it('admits an action in the row list', () => {
    expect(admit(row, { subject: key, op: 'start' })).toEqual({ ok: true });
  });

  it('rejects an action the row does not list', () => {
    const result = admit(row, { subject: key, op: 'merge' });
    expect(result.ok).toBe(false);
  });

  it('rejects a disabled action with its reason', () => {
    const disabled = { ...row, presentation: { ...row.presentation, actions: [{ op: 'settle' as const, disabled: 'run still draining' }] } };
    expect(admit(disabled, { subject: key, op: 'settle' })).toEqual({ ok: false, reason: 'run still draining' });
  });

  describe('ops the amended table adds (#688)', () => {
    const rowsOf = (src: Sources) => deriveRows(src, NOW).rows;

    it('admits reply on a working row', () => {
      const t = thread(threadIdFor(key, 'u1'));
      const l = launch(key, { threadId: t.threadId, sentAt: iso(-20 * MIN) });
      const working = byKey(rowsOf(sources({ issues: [issue(1)], threads: [t], launches: [l] })), key);
      expect(working.presentation.label).toBe('Working');
      expect(admit(working, { subject: key, op: 'reply' })).toEqual({ ok: true });
      expect(admit(working, { subject: key, op: 'start' }).ok).toBe(false);
    });

    it('admits close on a blocked story', () => {
      const blocked = byKey(rowsOf(sources({ issues: [issue(1, { blockedBy: [{ ref: `${REPO}#9`, state: 'open' }] })] })), key);
      expect(blocked.state).toMatchObject({ kind: 'idle', facts: { kind: 'blocked' } });
      expect(admit(blocked, { subject: key, op: 'close' })).toEqual({ ok: true });
    });

    it('admits thread-on-this on a PR row', () => {
      const prKey = `pr:${REPO}#10`;
      const prRow = byKey(rowsOf(sources({ prs: [pr(10)] })), prKey);
      expect(admit(prRow, { subject: prKey, op: 'thread-on-this' })).toEqual({ ok: true });
      expect(admit(prRow, { subject: prKey, op: 'start' }).ok).toBe(false);
    });
  });

  it('rejects a request naming another subject', () => {
    expect(admit(row, { subject: `story:${REPO}#2`, op: 'start' }).ok).toBe(false);
  });
});

describe('deriveRows row cache', () => {
  const many = (): IssueFacts[] => [1, 2, 3, 4, 5].map((n) => issue(n));

  it('recomputes every row on the first call and none when nothing changed', () => {
    const cache = createRowCache();
    deriveRows(sources({ issues: many() }), NOW, cache);
    expect(cache.recomputed).toHaveLength(5);
    deriveRows(sources({ issues: many() }), NOW, cache);
    expect(cache.recomputed).toEqual([]);
  });

  it('recomputes one row when one issue changes between two calls', () => {
    const cache = createRowCache();
    deriveRows(sources({ issues: many() }), NOW, cache);
    const changed = many().map((i) => (i.number === 3 ? { ...i, labels: ['on-hold'] } : i));
    const { rows } = deriveRows(sources({ issues: changed }), NOW, cache);
    expect(cache.recomputed).toEqual([`story:${REPO}#3`]);
    expect(byKey(rows, `story:${REPO}#3`).presentation.section).toBe('held');
  });

  it('recomputes only the PR row when the PR it hands to a story changes, and the story rows when their thread changes', () => {
    const storyKey = `story:${REPO}#1`;
    const id = threadIdFor(storyKey, 'u1');
    const base = { issues: [issue(1), issue(2)], prs: [pr(10, { closes: [storyKey] })], launches: [launch(storyKey)] };
    const cache = createRowCache();
    deriveRows(sources({ ...base, threads: [thread(id)] }), NOW, cache);
    deriveRows(sources({ ...base, threads: [thread(id, { openUserInput: 'which one?' })] }), NOW, cache);
    expect([...cache.recomputed].sort()).toEqual([`pr:${REPO}#10`, storyKey]);
  });

  // #896: the key reads each thread's id and version, not the JSON of its messages.
  it('reuses a row whose thread keeps its version although its message text differs, and recomputes when the version changes', () => {
    const storyKey = `story:${REPO}#1`;
    const id = threadIdFor(storyKey, 'u1');
    const base = { issues: [issue(1), issue(2)], prs: [pr(10, { closes: [storyKey] })], launches: [launch(storyKey)] };
    const withText = (text: string, version: string): ThreadFacts => thread(id, { version, messages: [{ id: 'm1', role: 'assistant', createdAt: iso(-2 * MIN), text, streaming: false, createdBy: null }] });
    const cache = createRowCache();
    deriveRows(sources({ ...base, threads: [withText('working\nGOAL: one', 'v1')] }), NOW, cache);

    deriveRows(sources({ ...base, threads: [withText('working\nGOAL: two', 'v1')] }), NOW, cache);
    expect(cache.recomputed).toEqual([]);

    deriveRows(sources({ ...base, threads: [withText('working\nGOAL: two', 'v2')] }), NOW, cache);
    expect([...cache.recomputed].sort()).toEqual([`pr:${REPO}#10`, storyKey]);
  });

  it('falls back to the thread JSON when a thread has no version', () => {
    const storyKey = `story:${REPO}#1`;
    const id = threadIdFor(storyKey, 'u1');
    const base = { issues: [issue(1)], launches: [launch(storyKey)] };
    const cache = createRowCache();
    deriveRows(sources({ ...base, threads: [thread(id)] }), NOW, cache);
    deriveRows(sources({ ...base, threads: [thread(id, { openUserInput: 'which one?' })] }), NOW, cache);
    expect(cache.recomputed).toEqual([storyKey]);
  });

  it('returns rows deep-equal to an uncached run, including the hidden story row', () => {
    const storyKey = `story:${REPO}#1`;
    const s = sources({ issues: [issue(1, { closingPrs: [{ repo: REPO, number: 10, url: 'u' }] }), issue(2)], prs: [pr(10, { closes: [storyKey], checks: 'pending' })] });
    const cache = createRowCache();
    deriveRows(s, NOW, cache);
    expect(deriveRows(s, NOW, cache)).toEqual(deriveRows(s, NOW));
    expect(byKey(deriveRows(s, NOW, cache).rows, storyKey).hidden).toBe(true);
  });

  it('matches an uncached run at every later instant, so a row that changes with the clock is recomputed', () => {
    const storyKey = `story:${REPO}#1`;
    const id = threadIdFor(storyKey, 'u1');
    const s = sources({
      issues: [issue(1, { createdAt: iso(-23 * HOUR), marker: { status: 'deferred', rawStatus: 'deferred', reason: null, until: '2026-10-10', confirmedAt: null } }), issue(2, { createdAt: iso(-23 * HOUR) }), issue(3)],
      prs: [pr(10, { createdAt: iso(-5 * HOUR) })],
      threads: [thread(id)],
      launches: [launch(storyKey)],
      snoozes: [{ subjectKey: `story:${REPO}#3`, until: iso(2 * HOUR), fingerprint: 'ready' }],
    });
    const cache = createRowCache();
    for (const offset of [0, 10 * MIN, 31 * MIN, HOUR, 90 * MIN, 2 * HOUR + 1, 3 * HOUR, 90 * MIN, 25 * HOUR, 4 * DAY]) {
      const at = new Date(NOW.getTime() + offset);
      expect(deriveRows(s, at, cache)).toEqual(deriveRows(s, at));
    }
  });

  it('drops the cache entry of a subject that left the sources', () => {
    const cache = createRowCache();
    deriveRows(sources({ issues: many() }), NOW, cache);
    deriveRows(sources({ issues: many().slice(0, 2) }), NOW, cache);
    expect(cache.entries.size).toBe(2);
  });
});

describe('deriveRows, a started story without the approved label (#723)', () => {
  const proposed = { storyDefault: 'proposed' as const };
  const KEY = `story:${REPO}#703`;

  it('lists a story labelled agent-in-progress outside the approve need', () => {
    const row = byKey(deriveRows(sources({ issues: [issue(703, { labels: ['agent-in-progress'] })], policy: proposed }), NOW).rows, KEY);
    expect(row.presentation.need).not.toBe('approve');
    expect(row.presentation.label).not.toBe('Approve?');
  });

  it('still lists an unlabelled story under approve', () => {
    const row = byKey(deriveRows(sources({ issues: [issue(703)], policy: proposed }), NOW).rows, KEY);
    expect(row.presentation).toMatchObject({ section: 'needs-you', need: 'approve' });
  });
});

describe('a story whose verify gate stopped (docketship#4089)', () => {
  const BANNER = '____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________';
  const KEY = `story:${REPO}#4089`;
  const VERIFY = { cmd: 'pnpm typecheck', timeoutMs: 10 * MIN };
  const endedDone = (): ThreadFacts =>
    thread(threadIdFor(KEY, 'u1'), {
      branch: 'story/x',
      runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-30 * MIN), runId: null }],
      messages: [{ id: 'm9', role: 'assistant', createdAt: iso(-6 * MIN), text: `Done.\n${BANNER}`, streaming: false, createdBy: null }],
    });
  const rowOf = (records: Array<{ claim: string; value: string }>, policy: Partial<RepoPolicy> = { verify: VERIFY }) => {
    const t = endedDone();
    const automation: AutomationRecord[] = records.map((r) => ({ threadId: t.threadId, rule: 'verify-gate', key: r.claim, value: r.value, at: iso(-3 * MIN) }));
    return byKey(deriveRows(sources({ issues: [issue(4089)], threads: [t], launches: [launch(KEY, { createdAt: iso(-31 * MIN) })], policy, automation }), NOW).rows, KEY);
  };

  it('reads needs-owner verify-failed with the command and the output tail after a second failure', () => {
    const row = rowOf([{ claim: 'm9', value: 'failed:def\nerror TS2345: bad' }]);
    expect(row.state.facts).toMatchObject({ kind: 'needs-owner', need: 'verify-failed', detail: expect.stringContaining('error TS2345: bad') });
    expect((row.state.facts as { detail: string }).detail).toContain('pnpm typecheck');
    expect(row.presentation).toMatchObject({ section: 'needs-you', label: 'Verify failed' });
  });

  it('reads needs-owner verify-failed when the command could not run', () => {
    const row = rowOf([{ claim: 'm9', value: 'not-run:agent-offline' }]);
    expect(row.state.facts).toMatchObject({ kind: 'needs-owner', need: 'verify-failed', detail: expect.stringContaining('agent-offline') });
  });

  it('keeps the row as before while the gate runs, and for a repo with no verify key', () => {
    expect(rowOf([{ claim: 'm9', value: `running:1:${iso(5 * MIN)}` }]).state.facts).not.toMatchObject({ need: 'verify-failed' });
    expect(rowOf([{ claim: 'm9', value: 'failed:def\nboom' }], {}).state.facts).not.toMatchObject({ need: 'verify-failed' });
  });
});

describe('a PR row whose Fix thread\'s verify gate stopped (docketship#4195)', () => {
  const BANNER = '____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________';
  const VERIFY = { cmd: 'pnpm typecheck', timeoutMs: 10 * MIN };
  const snap = pr(10);
  const id = threadIdFor(snap.key, 'u1');
  const endedDone = (): ThreadFacts =>
    thread(id, {
      branch: 'story/x',
      runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-30 * MIN), runId: null }],
      messages: [{ id: 'm9', role: 'assistant', createdAt: iso(-6 * MIN), text: `Pushed.\n${BANNER}`, streaming: false, createdBy: null }],
    });
  const rowOf = (records: Array<{ claim: string; value: string }>, policy: Partial<RepoPolicy> = { verify: VERIFY }) => {
    const automation: AutomationRecord[] = records.map((r) => ({ threadId: id, rule: 'verify-gate', key: r.claim, value: r.value, at: iso(-3 * MIN) }));
    return byKey(deriveRows(sources({ prs: [snap], threads: [endedDone()], launches: [launch(snap.key, { threadId: id, kind: 'fix', createdAt: iso(-31 * MIN) })], policy, automation }), NOW).rows, snap.key);
  };

  it('reads needs-owner verify-failed with the command and the output tail after a second failure', () => {
    const row = rowOf([{ claim: 'm9', value: 'failed:def\nerror TS2345: bad' }]);
    expect(row.state.facts).toMatchObject({ kind: 'needs-owner', need: 'verify-failed', detail: expect.stringContaining('error TS2345: bad') });
    expect((row.state.facts as { detail: string }).detail).toContain('pnpm typecheck');
    expect(row.presentation).toMatchObject({ section: 'needs-you', label: 'Verify failed' });
  });

  it('reads needs-owner verify-failed when the command could not run', () => {
    expect(rowOf([{ claim: 'm9', value: 'not-run:agent-offline' }]).state.facts).toMatchObject({ kind: 'needs-owner', need: 'verify-failed', detail: expect.stringContaining('agent-offline') });
  });

  it('offers the thread and Close PR on the PR row, never the issue Close', () => {
    const ops = rowOf([{ claim: 'm9', value: 'failed:def\nboom' }]).presentation.actions.map((a) => a.op);
    expect(ops).toEqual(expect.arrayContaining(['thread-on-this', 'close-pr', 'open-pr']));
    expect(ops).not.toContain('close');
  });

  it('keeps the row as before while the gate runs, and for a repo with no verify key', () => {
    expect(rowOf([{ claim: 'm9', value: `running:1:${iso(5 * MIN)}` }]).state.facts).not.toMatchObject({ need: 'verify-failed' });
    expect(rowOf([{ claim: 'm9', value: 'failed:def\nboom' }], {}).state.facts).not.toMatchObject({ need: 'verify-failed' });
  });
});

describe('a done-claimed story the bridge closes itself (docketship#1873)', () => {
  const BANNER = '____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________';
  const KEY = `story:${REPO}#1873`;
  const settledDone = (): ThreadFacts =>
    thread(threadIdFor(KEY, 'u1'), {
      createdAt: iso(-30 * MIN),
      settledAt: iso(-5 * MIN),
      runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-30 * MIN), runId: null }],
      messages: [{ id: 'm9', role: 'assistant', createdAt: iso(-6 * MIN), text: `Both Done-when items hold.\n${BANNER}`, streaming: false, createdBy: null }],
    });
  const closing = (over: Partial<IssueFacts> = {}, policy: Partial<RepoPolicy> = {}, automation: AutomationRecord[] = []) => {
    const t = settledDone();
    const issues = [issue(1873, over)];
    const launches = [launch(KEY, { createdAt: iso(-31 * MIN) })];
    const rows = deriveRows(sources({ issues, threads: [t], launches, policy, automation }), NOW).rows;
    const actions = due({ rows, bound: new Map([[KEY, [t]]]), allThreads: new Map([[t.threadId, t]]), launches, automation, prs: [], issues, budgets: DEFAULT_BUDGETS, now: NOW });
    return { facts: byKey(rows, KEY).state.facts, actions, t };
  };

  it('marks the done-claimed row for closing and asks for one close-claimed action naming the thread', () => {
    const { facts, actions, t } = closing();
    expect(facts).toMatchObject({ kind: 'needs-owner', need: 'done-claimed', autoClose: true });
    expect(actions).toEqual([{ rule: 'close-claimed', threadId: t.threadId, subject: KEY }]);
  });

  it('closes a story whose resolved risk is some', () => {
    expect(closing({}, { risk: 'some' }).actions.map((a) => a.rule)).toEqual(['close-claimed']);
  });

  it('holds a story whose resolved scope risk is high', () => {
    const { facts, actions } = closing({}, { risk: 'high' });
    expect(facts).toMatchObject({ kind: 'needs-owner', need: 'done-claimed', detail: expect.stringContaining('risk is high') });
    expect(facts).not.toHaveProperty('autoClose');
    expect(actions).toEqual([]);
  });

  it('holds a story with an unaccepted owner: Done-when item', () => {
    const { facts, actions } = closing({ openOwnerItems: 1 });
    expect(facts).toMatchObject({ need: 'done-claimed', detail: expect.stringContaining('owner: Done-when') });
    expect(actions).toEqual([]);
  });

  it('holds a story that carries one of the repo merge_hold labels', () => {
    const { facts, actions } = closing({ labels: ['risk/schema'] }, { mergeHold: { hold: [], holdPaths: [], labels: ['risk/schema'] } });
    expect(facts).toMatchObject({ need: 'done-claimed', detail: expect.stringContaining('risk/schema') });
    expect(actions).toEqual([]);
  });

  it('holds a started story that carries a policy approval label such as risk/security', () => {
    const { facts, actions } = closing({ labels: ['risk/security', 'agent-in-progress'] });
    expect(facts).toMatchObject({ need: 'done-claimed', detail: expect.stringContaining('risk/security') });
    expect(facts).not.toHaveProperty('autoClose');
    expect(actions).toEqual([]);
  });

  it('holds a story whose title matches a merge_hold pattern', () => {
    expect(closing({ title: 'Rotate the signing key' }, { mergeHold: { hold: ['signing key'], holdPaths: [], labels: [] } }).actions).toEqual([]);
  });

  it('closes nothing for a story the post-merge failure labelled needs-decision: its row no longer reads done-claimed', () => {
    const { facts, actions } = closing({ labels: ['needs-decision'] });
    expect(facts).not.toMatchObject({ need: 'done-claimed' });
    expect(actions.map((a) => a.rule)).not.toContain('close-claimed');
  });

  it('asks for the close once per thread: a close-claimed record stops the next tick', () => {
    const t = settledDone();
    const record: AutomationRecord = { threadId: t.threadId, rule: 'close-claimed', key: null, value: null, at: iso(-MIN), messageId: null, status: 'sent' };
    expect(closing({}, {}, [record]).actions).toEqual([]);
  });

  describe('with an open PR that names the story', () => {
    const withPr = (prSnapshot: PrSnapshot) => {
      const t = settledDone();
      const issues = [issue(1873)];
      const launches = [launch(KEY, { createdAt: iso(-31 * MIN) })];
      const rows = deriveRows(sources({ issues, threads: [t], launches }), NOW).rows;
      return explainDue({ rows, bound: new Map([[KEY, [t]]]), allThreads: new Map([[t.threadId, t]]), launches, automation: [], prs: [prSnapshot], issues, budgets: DEFAULT_BUDGETS, now: NOW });
    };
    const closeDecision = (explained: ReturnType<typeof explainDue>) => explained.decisions.find((d) => d.rule === 'close-claimed');

    it('closes the story when the open PR names another story', () => {
      const explained = withPr(pr(900, { headRef: 'story/1874-other', closes: [`story:${REPO}#1874`] }));
      expect(explained.actions.map((a) => a.rule)).toEqual(['close-claimed']);
    });

    it('skips the close, naming the PR, when the PR closes list names the story', () => {
      const explained = withPr(pr(900, { headRef: 'fix/thing', closes: [KEY] }));
      expect(explained.actions).toEqual([]);
      expect(closeDecision(explained)).toMatchObject({ verdict: 'skipped', reason: expect.stringContaining('#900') });
    });

    it('skips the close, naming the PR, when the closes list is empty and the head branch is story/<N>-slug', () => {
      const explained = withPr(pr(900, { headRef: 'story/1873-the-thing', closes: [] }));
      expect(explained.actions).toEqual([]);
      expect(closeDecision(explained)).toMatchObject({ verdict: 'skipped', reason: expect.stringContaining('#900') });
    });

    it('does not read story/18730-slug or story/E1-18730-slug as the story', () => {
      expect(withPr(pr(900, { headRef: 'story/18730-the-thing', closes: [] })).actions.map((a) => a.rule)).toEqual(['close-claimed']);
      expect(withPr(pr(900, { headRef: 'story/E1-18730-the-thing', closes: [] })).actions.map((a) => a.rule)).toEqual(['close-claimed']);
    });

    // docketship#2654: the hub closed #2646 while PR #2654 on story/HUBLOAD-2646-... was open with no closing keyword in its body.
    it('skips the close when the head branch is story/<EPIC>-<N>-slug', () => {
      const explained = withPr(pr(900, { headRef: 'story/HUBLOAD-1873-the-thing', closes: [] }));
      expect(explained.actions).toEqual([]);
      expect(closeDecision(explained)).toMatchObject({ verdict: 'skipped', reason: expect.stringContaining('story/HUBLOAD-1873-the-thing') });
    });

    // docketship#4861: prediction#2599 read "Thread says done" while PR #3011, which closes it, was open; the story's own closing list no longer held the PR.
    describe('in the derived row, when the story own closing list lacks the PR', () => {
      const derivedWith = (prSnapshot: PrSnapshot) => {
        const t = settledDone();
        const launches = [launch(KEY, { createdAt: iso(-31 * MIN) })];
        return byKey(deriveRows(sources({ issues: [issue(1873)], prs: [prSnapshot], threads: [t], launches }), NOW).rows, KEY);
      };

      it('reads in-review, not done-claimed, when the PR closes list names the story', () => {
        const row = derivedWith(pr(900, { headRef: 'fix/thing', closes: [KEY] }));
        expect(row.state.facts).toMatchObject({ kind: 'in-review', prs: [{ repo: REPO, number: 900 }] });
        expect(row.presentation.label).not.toBe('Thread says done');
      });

      it('reads in-review when the PR head branch is story/<EPIC>-<N>-slug and its closes list is empty', () => {
        expect(derivedWith(pr(900, { headRef: 'story/FIXCLEAR-1873-the-thing', closes: [] })).state.facts).toMatchObject({ kind: 'in-review', prs: [{ number: 900 }] });
      });

      it('reads done-claimed when the open PR names another story', () => {
        expect(derivedWith(pr(900, { headRef: 'story/18730-the-thing', closes: [`story:${REPO}#1874`] })).state.facts).toMatchObject({ kind: 'needs-owner', need: 'done-claimed' });
      });

      // prediction#2599, 2026-11-27: the hub wrote `ready / wake undelivered` at 19:45Z while PR #3011 was open, and the row read done-claimed once the build thread settled at 20:47Z.
      it('reads in-review, and sends no close-claimed, when a wake-undelivered marker made the story ready while its closing PR stays open', () => {
        const t = settledDone();
        const launches = [launch(KEY, { createdAt: iso(-31 * MIN) })];
        const wake = { status: 'ready' as const, rawStatus: 'ready', reason: UNDELIVERED_WAKE_REASON, until: null, confirmedAt: iso(-40 * MIN) };
        const issues = [issue(1873, { marker: wake, closingPrs: [{ repo: REPO, number: 900, url: `https://github.com/${REPO}/pull/900` }] })];
        const prs = [pr(900, { headRef: 'fix/thing', closes: [KEY], mergeable: 'CONFLICTING', checks: 'failure' })];
        const rows = deriveRows(sources({ issues, prs, threads: [t], launches }), NOW).rows;
        expect(byKey(rows, KEY).state.facts).toMatchObject({ kind: 'in-review', prs: [{ number: 900 }] });
        const actions = due({ rows, bound: new Map([[KEY, [t]]]), allThreads: new Map([[t.threadId, t]]), launches, automation: [], prs, issues, budgets: DEFAULT_BUDGETS, now: NOW });
        expect(actions.map((a) => a.rule)).not.toContain('close-claimed');
      });

      it('reads done-claimed when the story/<N> PR sits in another repo', () => {
        const other = pr(900, { key: 'pr:acme/other#900', repo: 'acme/other', headRef: 'story/1873-the-thing', closes: [] });
        expect(derivedWith(other).state.facts).toMatchObject({ kind: 'needs-owner', need: 'done-claimed' });
      });
    });
  });

  describe('with a cleanup thread (docketship#1947)', () => {
    const CLEANUP_ID = threadIdFor(KEY, 'c1');
    const cleanupLaunch = (): LaunchRecord => launch(KEY, { threadId: CLEANUP_ID, kind: 'cleanup', createdAt: iso(-8 * MIN) });
    const cleanupThread = (): ThreadFacts => ({ ...settledDone(), threadId: CLEANUP_ID, createdAt: iso(-8 * MIN), settledAt: iso(-2 * MIN) });
    const run = (threads: ThreadFacts[], launches: LaunchRecord[]) => {
      const issues = [issue(1873)];
      const rows = deriveRows(sources({ issues, threads, launches }), NOW).rows;
      const actions = due({ rows, bound: new Map([[KEY, threads]]), allThreads: new Map(threads.map((t) => [t.threadId, t])), launches, automation: [], prs: [], issues, budgets: DEFAULT_BUDGETS, now: NOW });
      return { facts: byKey(rows, KEY).state.facts, actions };
    };

    it('does not read done-claimed when the last bound thread is a cleanup that settled done, and sends no close-claimed', () => {
      const { facts, actions } = run([cleanupThread()], [cleanupLaunch()]);
      expect(facts).not.toMatchObject({ need: 'done-claimed' });
      expect(actions.map((a) => a.rule)).not.toContain('close-claimed');
    });

    it('still reads done-claimed for a non-cleanup thread that settled done when a later cleanup thread also settled', () => {
      const t = settledDone();
      const { facts, actions } = run([t, cleanupThread()], [launch(KEY, { createdAt: iso(-31 * MIN) }), cleanupLaunch()]);
      expect(facts).toMatchObject({ kind: 'needs-owner', need: 'done-claimed', autoClose: true });
      expect(actions).toEqual([{ rule: 'close-claimed', threadId: t.threadId, subject: KEY }]);
    });

    it('closeClaimedActions skips a claim whose thread is a cleanup launch even when the row reads done-claimed', () => {
      const t = settledDone();
      const issues = [issue(1873)];
      const rows = deriveRows(sources({ issues, threads: [t], launches: [launch(KEY, { createdAt: iso(-31 * MIN) })] }), NOW).rows;
      expect(byKey(rows, KEY).state.facts).toMatchObject({ need: 'done-claimed', autoClose: true });
      const asCleanup = [launch(KEY, { threadId: t.threadId, kind: 'cleanup', createdAt: iso(-31 * MIN) })];
      const actions = due({ rows, bound: new Map([[KEY, [t]]]), allThreads: new Map([[t.threadId, t]]), launches: asCleanup, automation: [], prs: [], issues, budgets: DEFAULT_BUDGETS, now: NOW });
      expect(actions.map((a) => a.rule)).not.toContain('close-claimed');
    });

    // docketship#1958: only a build thread claims a story done; a define, repro, fix or answer thread's settle block ends that thread, not the story.
    // An answer thread records James's answers and marks the story ready (src/templates/answer-issue.md); Alpha closed #1935 after one.
    for (const kind of ['define', 'repro', 'fix', 'answer'] as const) {
      it(`does not read done-claimed when the last bound thread is a ${kind} launch that settled done, and sends no close-claimed`, () => {
        const t = settledDone();
        const { facts, actions } = run([t], [launch(KEY, { threadId: t.threadId, kind, createdAt: iso(-31 * MIN) })]);
        expect(facts).not.toMatchObject({ need: 'done-claimed' });
        expect(actions.map((a) => a.rule)).not.toContain('close-claimed');
      });
    }

    it('closeClaimedActions skips a claim whose thread is a define launch even when the row reads done-claimed', () => {
      const t = settledDone();
      const issues = [issue(1873)];
      const rows = deriveRows(sources({ issues, threads: [t], launches: [launch(KEY, { createdAt: iso(-31 * MIN) })] }), NOW).rows;
      expect(byKey(rows, KEY).state.facts).toMatchObject({ need: 'done-claimed', autoClose: true });
      const asDefine = [launch(KEY, { threadId: t.threadId, kind: 'define', createdAt: iso(-31 * MIN) })];
      const actions = due({ rows, bound: new Map([[KEY, [t]]]), allThreads: new Map([[t.threadId, t]]), launches: asDefine, automation: [], prs: [], issues, budgets: DEFAULT_BUDGETS, now: NOW });
      expect(actions.map((a) => a.rule)).not.toContain('close-claimed');
    });
  });

  // docketship#3248: a `cleanup/records` thread bound to #3244 by its key settled done with no launch record, and the hub closed #3244 with none of its work built.
  describe('with a thread that has no launch record (docketship#3248)', () => {
    const run = (branch: string | null, launches: LaunchRecord[] = []) => {
      const t = { ...settledDone(), branch };
      const issues = [issue(1873)];
      const rows = deriveRows(sources({ issues, threads: [t], launches }), NOW).rows;
      const actions = due({ rows, bound: new Map([[KEY, [t]]]), allThreads: new Map([[t.threadId, t]]), launches, automation: [], prs: [], issues, budgets: DEFAULT_BUDGETS, now: NOW });
      return { facts: byKey(rows, KEY).state.facts, actions, t };
    };

    it('does not read done-claimed and sends no close-claimed for a settled cleanup/records thread', () => {
      const { facts, actions } = run('cleanup/records');
      expect(facts).not.toMatchObject({ need: 'done-claimed' });
      expect(actions.map((a) => a.rule)).not.toContain('close-claimed');
    });

    it('does not claim on a thread with no branch, an answer/ branch, or a story/ branch naming another story', () => {
      for (const branch of [null, 'answer/1873-q', 'story/18730-other', 'story/1874-other']) {
        const { facts, actions } = run(branch);
        expect(facts, String(branch)).not.toMatchObject({ need: 'done-claimed' });
        expect(actions.map((a) => a.rule), String(branch)).not.toContain('close-claimed');
      }
    });

    it('closeClaimedActions sends no close-claimed for a cleanup/records thread even when the row reads done-claimed', () => {
      const t = { ...settledDone(), branch: 'cleanup/records' };
      const issues = [issue(1873)];
      const rows = deriveRows(sources({ issues, threads: [t], launches: [launch(KEY, { createdAt: iso(-31 * MIN) })] }), NOW).rows;
      expect(byKey(rows, KEY).state.facts).toMatchObject({ need: 'done-claimed', autoClose: true });
      const actions = due({ rows, bound: new Map([[KEY, [t]]]), allThreads: new Map([[t.threadId, t]]), launches: [], automation: [], prs: [], issues, budgets: DEFAULT_BUDGETS, now: NOW });
      expect(actions.map((a) => a.rule)).not.toContain('close-claimed');
    });

    it('still closes for a thread on story/<n>-slug or story/<EPIC>-<n>-slug with no launch record', () => {
      for (const branch of ['story/1873-the-thing', 'story/E1-1873-the-thing']) {
        const { facts, actions, t } = run(branch);
        expect(facts, branch).toMatchObject({ need: 'done-claimed', autoClose: true });
        expect(actions, branch).toEqual([{ rule: 'close-claimed', threadId: t.threadId, subject: KEY }]);
      }
    });

    it('still closes for a thread with a start launch record on any branch', () => {
      const t0 = settledDone();
      const { facts, actions } = run('cleanup/records', [launch(KEY, { threadId: t0.threadId, kind: 'start', createdAt: iso(-31 * MIN) })]);
      expect(facts).toMatchObject({ need: 'done-claimed', autoClose: true });
      expect(actions.map((a) => a.rule)).toEqual(['close-claimed']);
    });
  });
});

describe('a ready story whose newest claimant thread wrote a blocked status is not closed (docketship#4631, #4653)', () => {
  const BANNER = '____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________'
  const KEY = `story:${REPO}#4631`
  const settledWith = (text: string, over: Partial<ThreadFacts> = {}): ThreadFacts =>
    thread(threadIdFor(KEY, 'u1'), {
      createdAt: iso(-30 * MIN),
      settledAt: iso(-5 * MIN),
      runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-30 * MIN), runId: null }],
      messages: [{ id: 'm9', role: 'assistant', createdAt: iso(-6 * MIN), text: `${text}\n${BANNER}`, streaming: false, createdBy: null }],
      ...over,
    })
  /** The status comment `issue-status ... blocked` wrote at `writtenAt`; its one blocker has closed since, so the row reads ready. */
  const blockedAt = (writtenAt: string): Partial<IssueFacts> => ({
    marker: { status: 'blocked', rawStatus: 'blocked', reason: 'waits on #9', until: null, confirmedAt: null, refs: [`${REPO}#9`] },
    markerRefs: [{ ref: `${REPO}#9`, state: 'closed' }],
    markerBy: { login: 'docketship[bot]', at: writtenAt },
  })
  const read = (t: ThreadFacts, over: Partial<IssueFacts> = {}) => {
    const issues = [issue(4631, over)]
    const launches = [launch(KEY, { createdAt: iso(-31 * MIN) })]
    const rows = deriveRows(sources({ issues, threads: [t], launches }), NOW).rows
    const actions = due({ rows, bound: new Map([[KEY, [t]]]), allThreads: new Map([[t.threadId, t]]), launches, automation: [], prs: [], issues, budgets: DEFAULT_BUDGETS, now: NOW })
    return { facts: byKey(rows, KEY).state.facts, actions }
  }

  it('gives a thread that ran issue-status blocked no autoClose and no close-claimed action, whatever its closing message says', () => {
    const { facts, actions } = read(settledWith('Both Done-when items hold.'), blockedAt(iso(-20 * MIN)))
    expect(facts).not.toHaveProperty('autoClose')
    expect(actions).toEqual([])
  })

  it('reads the typed write, not the words: a closing message with no mention of blocked still loses autoClose', () => {
    const { facts } = read(settledWith('Nothing to report.'), blockedAt(iso(-20 * MIN)))
    expect(facts).not.toHaveProperty('autoClose')
  })

  it('still closes a story whose thread never wrote a blocked status and mentions blocked in its closing message', () => {
    const t = settledWith('Story #4631 is still blocked, status blocked, issue-status blocked. Both Done-when items hold.')
    const { facts, actions } = read(t)
    expect(facts).toMatchObject({ kind: 'needs-owner', need: 'done-claimed', autoClose: true })
    expect(actions).toEqual([{ rule: 'close-claimed', threadId: t.threadId, subject: KEY }])
  })

  it('still closes a story whose blocked status was written before the thread started', () => {
    const { facts } = read(settledWith('Both Done-when items hold.'), blockedAt(iso(-3 * 60 * MIN)))
    expect(facts).toMatchObject({ kind: 'needs-owner', need: 'done-claimed', autoClose: true })
  })

  it('still closes a story whose build thread linked a PR and the status no longer reads blocked', () => {
    const t = settledWith('The blocked label came off, so I built it. Both Done-when items hold.', { pullRequests: [{ repo: REPO, number: 77, source: 'created' }] })
    const { facts } = read(t)
    expect(facts).toMatchObject({ kind: 'needs-owner', need: 'done-claimed', autoClose: true })
  })
})

// docketship#3466: a conflicting PR row whose thread spent its nudge cap has no rebase reply left to wait for, so it returns to needs-you.
// Live, 2026-12-25: the owner marked a PR reviewed, and its card went on asking for that press while the PR sat mergeable.
describe('a PR row whose thread waits on the owner to mark it reviewed', () => {
  const rowOf = (text: string, over: Partial<PrSnapshot>) => {
    const snap = pr(10, over);
    const id = threadIdFor(snap.key, 'u1');
    const ended = thread(id, {
      runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-20 * MIN), runId: null }],
      messages: [{ id: 'm1', role: 'assistant', createdAt: iso(-2 * MIN), text, streaming: false, createdBy: null }],
    });
    return byKey(deriveRows(sources({ prs: [snap], threads: [ended], launches: [launch(snap.key, { threadId: id, kind: 'review' })] }), NOW).rows, snap.key);
  };
  const ASK = 'WAITING ON OWNER: press `Mark reviewed` on PR 10 (only the owner can record it)';
  const head = pr(10).headSha;

  it('drops the request once this head is marked reviewed, so the row reads the PR', () => {
    const r = rowOf(ASK, { reviewedSha: head });
    expect(r?.state.kind).toBe('idle');
    expect(r?.state.facts.kind).toBe('mergeable');
    expect(r?.presentation.label).not.toMatch(/mark reviewed/i);
  });
  it('keeps the request while the head is not reviewed, or only an older head is', () => {
    expect(rowOf(ASK, {})?.state.kind).toBe('busy');
    expect(rowOf(ASK, { reviewedSha: 'old' })?.state.kind).toBe('busy');
  });
  it('keeps any other request on a reviewed head', () => {
    expect(rowOf('WAITING ON OWNER: run the migration for PR 10 on the server (Claude has no access)', { reviewedSha: head })?.state.kind).toBe('busy');
  });
});

describe('a conflicting PR row whose thread ended waiting on the owner (#3466)', () => {
  const snap = pr(10, { mergeable: 'CONFLICTING' });
  const id = threadIdFor(snap.key, 'u1');
  const ended = thread(id, {
    runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-20 * MIN), runId: null }],
    messages: [{ id: 'm1', role: 'assistant', createdAt: iso(-2 * MIN), text: 'WAITING ON OWNER: press Merge on PR 10 once CI is green (Claude cannot press it)', streaming: false, createdBy: null }],
  });
  const nudge = (n: number): AutomationRecord => ({ threadId: id, rule: 'nudge', key: null, value: null, at: iso(-(10 - n) * MIN), messageId: `n${n}` });
  const rowWith = (nudges: number) =>
    byKey(deriveRows(sources({ prs: [snap], threads: [ended], launches: [launch(snap.key, { threadId: id, kind: 'fix' })], automation: Array.from({ length: nudges }, (_, i) => nudge(i + 1)) }), NOW).rows, snap.key);

  it('reads Rebasing while the thread has nudges left', () => {
    for (const n of [0, DEFAULT_BUDGETS.nudgeCap - 1]) {
      const row = rowWith(n);
      expect(row.presentation.section).toBe('waiting');
      expect(row.presentation.label).toMatch(/^Rebasing/);
    }
  });

  it('returns to needs-you with a decision that names the spent cap once the thread used every nudge', () => {
    const row = rowWith(DEFAULT_BUDGETS.nudgeCap);
    expect(row.presentation.section).toBe('needs-you');
    expect(row.presentation.label).not.toMatch(/^Rebasing/);
    expect(row.presentation.decision?.question).toContain(`${DEFAULT_BUDGETS.nudgeCap} nudges`);
    expect(row.presentation.decision?.options.map((o) => o.op)).toContain('reply');
    expect(row.presentation.actions.map((a) => a.op)).toContain('discuss');
  });
});

// STL-2: a story or epic row names the state and the table row that decided it, so the row log can record both.
describe('deriveRows decided (STL-2)', () => {
  const BANNER = '____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________';
  const KEY = `story:${REPO}#3601`;
  const closingPr = { repo: REPO, number: 7, url: `https://github.com/${REPO}/pull/7` };
  const settledDone = (key: string): ThreadFacts =>
    thread(threadIdFor(key, 'u1'), {
      createdAt: iso(-30 * MIN),
      settledAt: iso(-5 * MIN),
      runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-30 * MIN), runId: null }],
      messages: [{ id: 'm9', role: 'assistant', createdAt: iso(-6 * MIN), text: `Both Done-when items hold.\n${BANNER}`, streaming: false, createdBy: null }],
    });
  const decidedOf = (over: Partial<IssueFacts>, extra: Parameters<typeof sources>[0] = {}) => {
    const key = over.key ?? KEY;
    return byKey(deriveRows(sources({ issues: [issue(3601, { key, ...over })], ...extra }), NOW).rows, key).decided;
  };

  it('names the first matching base row of a story', () => {
    expect(decidedOf({})).toEqual({ by: 'ready', state: 'Ready' });
    expect(decidedOf({ labels: ['on-hold'] })).toEqual({ by: 'held-on-hold', state: 'HeldOnHold' });
    expect(decidedOf({ closingPrs: [closingPr] })).toEqual({ by: 'in-review', state: 'InReview' });
  });

  it('names decision-over-review and Answer for a needs-decision story with an open closing PR', () => {
    expect(decidedOf({ labels: ['needs-decision'], closingPrs: [closingPr] })).toEqual({ by: 'decision-over-review', state: 'Answer' });
  });

  it('names the done-claimed override row when the last thread settled saying done', () => {
    expect(decidedOf({}, { threads: [settledDone(KEY)], launches: [launch(KEY, { createdAt: iso(-31 * MIN) })] })).toEqual({ by: 'done-claimed', state: 'DoneClaimed' });
  });

  it('names a base row of an epic, and the verify-close row once every child is closed', () => {
    const key = `epic:${REPO}#3601`;
    expect(decidedOf({ key, kind: 'epic' })).toEqual({ by: 'ready', state: 'Ready' });
    expect(decidedOf({ key, kind: 'epic', children: [{ ref: `${REPO}#3602`, state: 'closed' }] })).toEqual({ by: 'verify-close', state: 'Verify' });
  });
});

// docketship#308: an owner's answer in the story's issue body outranks the ended thread's last line, and a story whose parked bullets are all answered gets no headline nudge.
describe('a story whose ended thread waits on the owner after the body answered the parked question (docketship#308)', () => {
  const KEY = `story:${REPO}#308`;
  const LONG = 'Should the hub send the story thread a nudge that rewords a question the owner has already answered in the issue body, given that the thread cannot read the issue?';
  const OPEN_QUESTION = 'Which of the two options should the story build?';
  const ended = (question: string): ThreadFacts =>
    thread(threadIdFor(KEY, 'u1'), {
      createdAt: iso(-40 * MIN),
      runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-40 * MIN), runId: null }],
      messages: [
        { id: 'm1', role: 'assistant', createdAt: iso(-30 * MIN), text: 'Claude recommends: option A.\nWAITING ON OWNER: ' + question + ' (Claude cannot pick)', streaming: false, createdBy: null },
        { id: 'm2', role: 'assistant', createdAt: iso(-5 * MIN), text: 'WAITING ON OWNER: ' + question + ' (Claude cannot pick)', streaming: false, createdBy: null },
      ],
    });
  const read = (question: string, over: Partial<IssueFacts>) => {
    const t = ended(question);
    const issues = [issue(308, over)];
    const launches = [launch(KEY, { createdAt: iso(-40 * MIN), threadId: t.threadId })];
    const rows = deriveRows(sources({ issues, threads: [t], launches }), NOW).rows;
    const actions = due({ rows, bound: new Map([[KEY, [t]]]), allThreads: new Map([[t.threadId, t]]), launches, automation: [], prs: [], issues, budgets: DEFAULT_BUDGETS, now: NOW });
    const row = byKey(rows, KEY);
    return { row, actions };
  };
  const answered: Partial<IssueFacts> = { parked: [], parkedAnswered: true };

  it('sends no headline-limits nudge when every parked bullet carries an Answer child', () => {
    const { actions } = read(LONG, answered);
    expect(actions.filter((a) => a.rule === 'nudge')).toEqual([]);
  });

  it('still sends the headline-limits nudge while a parked bullet is unanswered', () => {
    const { actions } = read(LONG, { parked: [LONG], labels: ['needs-decision'] });
    expect(actions.filter((a) => a.rule === 'nudge')).toHaveLength(1);
  });

  it('keeps the row out of needs-you with the thread question as its label when every parked bullet is answered', () => {
    const { row } = read(OPEN_QUESTION, answered);
    expect(row.presentation.label).not.toContain(OPEN_QUESTION);
    expect(row.presentation.section).not.toBe('needs-you');
  });

  it('shows the open question in needs-you while one parked bullet is unanswered', () => {
    const { row } = read(OPEN_QUESTION, { parked: [OPEN_QUESTION], labels: ['needs-decision'] });
    expect(row.presentation.section).toBe('needs-you');
    expect(JSON.stringify(row.presentation)).toContain(OPEN_QUESTION);
  });
});
