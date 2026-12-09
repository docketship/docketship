import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest'
import { buildRows, renderRows, storyFromBranch, storyFromDescription } from '../../../../src/producer/threads/report.js';
import type { T3Thread } from '../../../../src/producer/common/t3db.js';
import { tmpDir } from '../../../helpers/tmp.js';

const thread = (over: Partial<T3Thread>): T3Thread => ({
  threadId: 't1', title: 'one', branch: null, worktreePath: null, projectTitle: 'demo', workspaceRoot: '/repo',
  sessionStatus: 'running', lastError: null, createdAt: '2026-09-23T12:00:00Z', updatedAt: '2026-09-23T12:00:00Z',
  pendingInput: 0, pendingApproval: 0,
  claudeSessionId: null, prs: [], ...over,
});

describe('story binding', () => {
  it('reads the id from story/<ID>-slug branches only', () => {
    expect(storyFromBranch('story/LEDGER-2-ack-first')).toBe('LEDGER-2');
    expect(storyFromBranch('t3code/21af621b')).toBeNull();
    expect(storyFromBranch(null)).toBeNull();
  });
  it('reads the id from a subagent description prefix', () => {
    expect(storyFromDescription('PARALLEL-2 plan wave')).toBe('PARALLEL-2');
    expect(storyFromDescription('Research T3 Code capabilities')).toBeNull();
  });
});

describe('buildRows', () => {
  it('a thread with no session id reads transcript not found and does not throw', () => {
    const rows = buildRows([thread({ claudeSessionId: null })], { roots: [], now: new Date('2026-09-23T13:00:00Z') });
    expect(rows[0]!.note).toBe('transcript not found');
    expect(rows[0]!.flag).toBeNull();
  });
  it('pending input flags waiting on you even without a transcript', () => {
    const rows = buildRows([thread({ pendingInput: 1 })], { roots: [], now: new Date() });
    expect(rows[0]!.flag).toBe('waiting on you');
  });
  it('ageMin comes from createdAt, not updatedAt (which moves on every turn)', () => {
    const now = new Date('2026-09-23T15:00:00Z');
    const rows = buildRows(
      [thread({ createdAt: '2026-09-23T12:00:00Z', updatedAt: '2026-09-23T14:59:00Z' })],
      { roots: [], now },
    );
    expect(rows[0]!.ageMin).toBe(180);
  });
});

describe('buildRows stall limit (CONFIG-5)', () => {
  let root: string;
  beforeEach(() => {
    root = tmpDir('rows-');
    mkdirSync(join(root, 'proj'));
  });
  const now = new Date('2026-09-23T13:00:00Z');
  function quietFor(minutes: number, sessionId = 's1'): void {
    const file = join(root, 'proj', `${sessionId}.jsonl`);
    writeFileSync(file, '');
    const at = new Date(now.getTime() - minutes * 60000);
    utimesSync(file, at, at);
  }
  const running = thread({ claudeSessionId: 's1', projectTitle: 'demo' });

  it('flags likely stalled at 30 quiet minutes when no limit is given', () => {
    quietFor(30);
    expect(buildRows([running], { roots: [root], now })[0]!.flag).toBe('likely stalled');
  });

  it('a repo whose resolved stall_limit is 45m flags likely stalled at 45 quiet minutes, not 30', () => {
    const stallLimitMin = (t: T3Thread) => (t.projectTitle === 'demo' ? 45 : 30);
    quietFor(30);
    expect(buildRows([running], { roots: [root], now, stallLimitMin })[0]!.flag).toBe('quiet 30m');
    quietFor(44);
    expect(buildRows([running], { roots: [root], now, stallLimitMin })[0]!.flag).toBe('quiet 44m');
    quietFor(45);
    expect(buildRows([running], { roots: [root], now, stallLimitMin })[0]!.flag).toBe('likely stalled');
  });

  it('applies each thread its own repo limit', () => {
    quietFor(40, 's1');
    quietFor(40, 's2');
    const rows = buildRows(
      [running, thread({ threadId: 't2', claudeSessionId: 's2', projectTitle: 'other' })],
      { roots: [root], now, stallLimitMin: (t) => (t.projectTitle === 'demo' ? 45 : 30) },
    );
    expect(rows.map((r) => r.flag)).toEqual(['quiet 40m', 'likely stalled']);
  });
});

describe('renderRows', () => {
  it('renders a Markdown table with one line per thread and an indented line per subagent', () => {
    const md = renderRows([{
      threadId: 't1', project: 'demo', title: 'one', branch: 'story/A-1-x', story: 'A-1', status: 'running',
      ageMin: 5, lastWriteMin: 1, flag: null, note: null, prs: [],
      subagents: [{ agentId: 'a', story: 'A-1', description: 'A-1 plan', model: 'sonnet', ageMin: 3, lastWriteMin: 0, complete: false, flag: null }],
    }]);
    expect(md).toContain('| demo | A-1 | one | running |');
    expect(md).toContain('| ↳ | A-1 | A-1 plan (sonnet) | working |');
  });

  it('escapes pipes and newlines in interpolated cells so they cannot break the table', () => {
    const md = renderRows([{
      threadId: 't1', project: 'demo', title: 'a|b\nc', branch: null, story: null, status: 'running',
      ageMin: 1, lastWriteMin: 1, flag: null, note: null, prs: [], subagents: [],
    }]);
    expect(md).toContain('a\\|b c');
    expect(md).not.toContain('a|b\nc');
  });
});
