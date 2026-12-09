import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findTranscript, readSession, subagentFlag, threadFlag } from '../../../../src/producer/threads/transcripts.js';
import { tmpDir } from '../../../helpers/tmp.js';

const line = (o: object) => JSON.stringify(o) + '\n';
const toolUse = (id: string, name: string, ts: string) =>
  line({ type: 'assistant', timestamp: ts, message: { content: [{ type: 'tool_use', id, name }] } });
const toolResult = (id: string, ts: string) =>
  line({ type: 'user', timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: id }] } });

function makeRoot(): { root: string; sessionDir: string } {
  const root = tmpDir('tx-');
  const sessionDir = path.join(root, '-Users-james--t3-worktrees-demo');
  fs.mkdirSync(sessionDir);
  return { root, sessionDir };
}

describe('findTranscript', () => {
  it('finds <session>.jsonl under any root by file name', () => {
    const { root, sessionDir } = makeRoot();
    fs.writeFileSync(path.join(sessionDir, 'sess-1.jsonl'), '');
    expect(findTranscript('sess-1', ['/nonexistent', root])).toBe(path.join(sessionDir, 'sess-1.jsonl'));
    expect(findTranscript('missing', [root])).toBeNull();
  });
});

describe('readSession', () => {
  it('reports an open tool call and subagent completion', () => {
    const { sessionDir } = makeRoot();
    const tx = path.join(sessionDir, 'sess-1.jsonl');
    fs.writeFileSync(tx,
      toolUse('tu1', 'Agent', '2026-09-23T12:00:00Z') + toolResult('tu1', '2026-09-23T12:00:01Z') +
      line({ type: 'attachment', timestamp: '2026-09-23T12:05:00Z', text: '<task-id>aDone</task-id><status>completed</status>' }) +
      toolUse('tu2', 'Bash', '2026-09-23T12:06:00Z'));
    const subs = path.join(sessionDir, 'sess-1', 'subagents');
    fs.mkdirSync(subs, { recursive: true });
    for (const id of ['aDone', 'aLive']) {
      fs.writeFileSync(path.join(subs, `agent-${id}.meta.json`),
        JSON.stringify({ description: `A-1 ${id}`, model: 'sonnet', toolUseId: `use-${id}`, requestShape: 'background' }));
      fs.writeFileSync(path.join(subs, `agent-${id}.jsonl`), line({ type: 'user', timestamp: '2026-09-23T12:00:00Z' }));
    }
    const s = readSession(tx);
    expect(s.openTool).toEqual({ name: 'Bash', since: '2026-09-23T12:06:00Z' });
    const byId = Object.fromEntries(s.subagents.map((x) => [x.agentId, x]));
    expect(byId.aDone!.complete).toBe(true);
    expect(byId.aLive!.complete).toBe(false);
    expect(byId.aLive!.description).toBe('A-1 aLive');
  });

  it('a foreground subagent completes on its tool result', () => {
    const { sessionDir } = makeRoot();
    const tx = path.join(sessionDir, 'sess-2.jsonl');
    fs.writeFileSync(tx, toolUse('use-f', 'Agent', '2026-09-23T12:00:00Z') + toolResult('use-f', '2026-09-23T12:10:00Z'));
    const subs = path.join(sessionDir, 'sess-2', 'subagents');
    fs.mkdirSync(subs, { recursive: true });
    fs.writeFileSync(path.join(subs, 'agent-f.meta.json'), JSON.stringify({ description: 'x', toolUseId: 'use-f', requestShape: 'foreground' }));
    fs.writeFileSync(path.join(subs, 'agent-f.jsonl'), '');
    expect(readSession(tx).subagents[0]!.complete).toBe(true);
  });
});

describe('flags', () => {
  const now = new Date('2026-09-23T13:00:00Z');
  const session = (lastWrite: string, openTool: { name: string; since: string } | null = null) =>
    ({ transcriptPath: 'x', lastWrite, openTool, subagents: [] });

  it('waiting on you beats everything', () => {
    expect(threadFlag({ sessionStatus: 'running', pendingInput: 1, pendingApproval: 0, session: session('2026-09-23T12:00:00Z'), now })).toBe('waiting on you');
  });
  it('an open tool reads in <tool> for Nm', () => {
    expect(threadFlag({ sessionStatus: 'running', pendingInput: 0, pendingApproval: 0,
      session: session('2026-09-23T12:20:00Z', { name: 'Bash', since: '2026-09-23T12:20:00Z' }), now })).toBe('in Bash for 40m');
  });
  it('quiet at 10m, likely stalled at 30m, nothing when not running', () => {
    const base = { pendingInput: 0, pendingApproval: 0, now };
    expect(threadFlag({ ...base, sessionStatus: 'running', session: session('2026-09-23T12:45:00Z') })).toBe('quiet 15m');
    expect(threadFlag({ ...base, sessionStatus: 'running', session: session('2026-09-23T12:00:00Z') })).toBe('likely stalled');
    expect(threadFlag({ ...base, sessionStatus: 'stopped', session: session('2026-09-23T12:00:00Z') })).toBeNull();
  });
  it('a live subagent under a stopped parent is orphaned', () => {
    const sub = { agentId: 'a', description: 'd', model: null, startedAt: '2026-09-23T12:00:00Z', lastWrite: '2026-09-23T12:59:00Z', complete: false };
    expect(subagentFlag({ sub, parentStatus: 'stopped', now })).toBe('orphaned');
    expect(subagentFlag({ sub, parentStatus: 'running', now })).toBeNull();
    expect(subagentFlag({ sub: { ...sub, lastWrite: '2026-09-23T12:20:00Z' }, parentStatus: 'running', now })).toBe('likely stalled');
  });
});
