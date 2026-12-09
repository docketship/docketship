// lib/threads/transcripts.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OpenTool } from '../../core/model.js';
import { ports } from '../../ports/index.js';
import { DEFAULT_STALL_LIMIT_MIN } from '../common/stall-limit.js';

export interface SubagentInfo { agentId: string; description: string; model: string | null; startedAt: string; lastWrite: string; complete: boolean }
export interface SessionInfo { transcriptPath: string; lastWrite: string; openTool: OpenTool | null; subagents: SubagentInfo[] }
export type Flag = 'waiting on you' | `in ${string} for ${number}m` | `quiet ${number}m` | 'likely stalled' | 'orphaned';

const TAIL_BYTES = 256 * 1024;
const PARENT_MAX_BYTES = 20 * 1024 * 1024;
const QUIET_MIN = 10;

export function transcriptRoots(): string[] {
  const env = ports().env.get('CONDUCTOR_TRANSCRIPT_ROOTS');
  if (env) return env.split(':').filter(Boolean);
  const home = os.homedir();
  const roots = [path.join(home, '.claude', 'projects')];
  const swap = path.join(home, '.claude-swap-backup', 'sessions');
  if (fs.existsSync(swap)) {
    for (const acct of fs.readdirSync(swap)) roots.push(path.join(swap, acct, 'projects'));
  }
  return roots.filter((r) => fs.existsSync(r));
}

export function findTranscript(sessionId: string, roots: string[]): string | null {
  for (const root of roots) {
    let dirs: string[];
    try {
      dirs = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const d of dirs) {
      const candidate = path.join(root, d, `${sessionId}.jsonl`);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function readTail(file: string, bytes: number): string {
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - bytes);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    return start === 0 ? text : text.slice(text.indexOf('\n') + 1);
  } finally {
    fs.closeSync(fd);
  }
}

function openToolFrom(tail: string): OpenTool | null {
  const uses: { id: string; name: string; since: string }[] = [];
  const results = new Set<string>();
  for (const raw of tail.split('\n')) {
    if (!raw.trim()) continue;
    let ev: { type?: string; timestamp?: string; message?: { content?: unknown } };
    try {
      ev = JSON.parse(raw);
    } catch {
      continue;
    }
    const content = ev.message?.content;
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      if (c && c.type === 'tool_use' && typeof c.id === 'string') uses.push({ id: c.id, name: String(c.name), since: ev.timestamp ?? '' });
      if (c && c.type === 'tool_result' && typeof c.tool_use_id === 'string') results.add(c.tool_use_id);
    }
  }
  const last = uses.at(-1);
  return last && !results.has(last.id) ? { name: last.name, since: last.since } : null;
}

function readSubagents(transcriptPath: string, parentText: string): SubagentInfo[] {
  const dir = path.join(transcriptPath.replace(/\.jsonl$/, ''), 'subagents');
  if (!fs.existsSync(dir)) return [];
  const out: SubagentInfo[] = [];
  for (const name of fs.readdirSync(dir)) {
    const m = name.match(/^agent-(.+)\.meta\.json$/);
    if (!m) continue;
    const agentId = m[1]!;
    let meta: { description?: string; model?: string; toolUseId?: string; requestShape?: string } = {};
    try {
      meta = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      // keep empty meta: the row still shows the agent id and its mtime
    }
    const jsonl = path.join(dir, `agent-${agentId}.jsonl`);
    const st = fs.existsSync(jsonl) ? fs.statSync(jsonl) : fs.statSync(path.join(dir, name));
    const byNotice = parentText.includes(`<task-id>${agentId}</task-id>`);
    const byResult = meta.requestShape !== 'background' && !!meta.toolUseId
      && parentText.includes(`"tool_use_id":"${meta.toolUseId}"`);
    out.push({
      agentId,
      description: meta.description ?? '',
      model: meta.model ?? null,
      startedAt: st.birthtime.toISOString(),
      lastWrite: st.mtime.toISOString(),
      complete: byNotice || byResult,
    });
  }
  return out;
}

export function readSession(transcriptPath: string): SessionInfo {
  const st = fs.statSync(transcriptPath);
  const parentText = st.size > PARENT_MAX_BYTES ? readTail(transcriptPath, PARENT_MAX_BYTES) : fs.readFileSync(transcriptPath, 'utf8');
  const tail = parentText.length > TAIL_BYTES ? parentText.slice(parentText.indexOf('\n', parentText.length - TAIL_BYTES) + 1) : parentText;
  return {
    transcriptPath,
    lastWrite: st.mtime.toISOString(),
    openTool: openToolFrom(tail),
    subagents: readSubagents(transcriptPath, parentText),
  };
}

const minutesSince = (iso: string, now: Date) => Math.floor((now.getTime() - new Date(iso).getTime()) / 60000);

export function threadFlag(input: { sessionStatus: string | null; pendingInput: number; pendingApproval: number; session: SessionInfo | null; now: Date; stallLimitMin?: number }): Flag | null {
  if (input.pendingInput > 0 || input.pendingApproval > 0) return 'waiting on you';
  if (input.sessionStatus !== 'running' || !input.session) return null;
  if (input.session.openTool) return `in ${input.session.openTool.name} for ${minutesSince(input.session.openTool.since, input.now)}m`;
  const quiet = minutesSince(input.session.lastWrite, input.now);
  if (quiet >= (input.stallLimitMin ?? DEFAULT_STALL_LIMIT_MIN)) return 'likely stalled';
  if (quiet >= QUIET_MIN) return `quiet ${quiet}m`;
  return null;
}

export function subagentFlag(input: { sub: SubagentInfo; parentStatus: string | null; now: Date; stallLimitMin?: number }): Flag | null {
  if (input.sub.complete) return null;
  if (input.parentStatus === 'stopped') return 'orphaned';
  const quiet = minutesSince(input.sub.lastWrite, input.now);
  if (quiet >= (input.stallLimitMin ?? DEFAULT_STALL_LIMIT_MIN)) return 'likely stalled';
  if (quiet >= QUIET_MIN) return `quiet ${quiet}m`;
  return null;
}
