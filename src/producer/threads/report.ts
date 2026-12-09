import type { T3Pr, T3Thread } from '../common/t3db.js';
import { findTranscript, readSession, subagentFlag, threadFlag, type SessionInfo } from './transcripts.js';

interface SubRow { agentId: string; story: string | null; description: string; model: string | null; ageMin: number; lastWriteMin: number; complete: boolean; flag: string | null }
export interface ThreadRow { threadId: string; project: string; title: string; branch: string | null; story: string | null; status: string; ageMin: number | null; lastWriteMin: number | null; flag: string | null; note: string | null; prs: T3Pr[]; subagents: SubRow[] }

const ID = '[A-Z][A-Z0-9]*-\\d+';
const mins = (iso: string, now: Date) => Math.max(0, Math.floor((now.getTime() - new Date(iso).getTime()) / 60000));

export function storyFromBranch(branch: string | null): string | null {
  const m = branch?.match(new RegExp(`^story/(${ID})(?:-|$)`));
  return m ? m[1]! : null;
}

export function storyFromDescription(desc: string): string | null {
  const m = desc.match(new RegExp(`^(${ID})\\b`));
  return m ? m[1]! : null;
}

export function buildRows(threads: T3Thread[], deps: { roots: string[]; now: Date; stallLimitMin?: (thread: T3Thread) => number }): ThreadRow[] {
  return threads.map((t) => {
    let session: SessionInfo | null = null;
    let note: string | null = null;
    const file = t.claudeSessionId ? findTranscript(t.claudeSessionId, deps.roots) : null;
    if (file) {
      try {
        session = readSession(file);
      } catch (err) {
        note = `transcript unreadable: ${String(err)}`;
      }
    } else {
      note = 'transcript not found';
    }
    const stallLimitMin = deps.stallLimitMin?.(t);
    const status = t.sessionStatus ?? 'unknown';
    const liveSubs = (session?.subagents ?? []).filter((s) => !s.complete || mins(s.lastWrite, deps.now) < 60);
    return {
      threadId: t.threadId,
      project: t.projectTitle,
      title: t.title,
      branch: t.branch,
      story: storyFromBranch(t.branch),
      status,
      ageMin: mins(t.createdAt, deps.now),
      lastWriteMin: session ? mins(session.lastWrite, deps.now) : null,
      flag: threadFlag({ sessionStatus: t.sessionStatus, pendingInput: t.pendingInput, pendingApproval: t.pendingApproval, session, now: deps.now, stallLimitMin }),
      note,
      prs: t.prs,
      subagents: liveSubs.map((s) => ({
        agentId: s.agentId,
        story: storyFromDescription(s.description),
        description: s.description,
        model: s.model,
        ageMin: mins(s.startedAt, deps.now),
        lastWriteMin: mins(s.lastWrite, deps.now),
        complete: s.complete,
        flag: subagentFlag({ sub: s, parentStatus: t.sessionStatus, now: deps.now, stallLimitMin }),
      })),
    };
  });
}

function cell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function renderRows(rows: ThreadRow[]): string {
  if (rows.length === 0) return 'No live T3 threads for this project.';
  const out = ['| project | story | thread | state | age | last write | flag |', '|---|---|---|---|---|---|---|'];
  for (const r of rows) {
    const pr = r.prs.find((p) => p.state === 'open');
    const state = pr ? `${r.status}, PR #${pr.number} open` : r.status;
    const age = r.ageMin === null ? '-' : `${r.ageMin}m`;
    const last = r.lastWriteMin === null ? '-' : `${r.lastWriteMin}m ago`;
    out.push(`| ${cell(r.project)} | ${cell(r.story ?? 'unbound')} | ${cell(r.title)} | ${cell(state)} | ${age} | ${last} | ${cell(r.flag ?? r.note ?? '')} |`);
    for (const s of r.subagents) {
      const label = s.model ? `${s.description} (${s.model})` : s.description;
      out.push(`| ↳ | ${cell(s.story ?? 'unbound')} | ${cell(label)} | ${s.complete ? 'done' : 'working'} | ${s.ageMin}m | ${s.lastWriteMin}m ago | ${cell(s.flag ?? '')} |`);
    }
  }
  return out.join('\n');
}
