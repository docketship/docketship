import fs from 'node:fs';
import { isFinishedRun } from '../../core/model.js';
import { queryOpenThreads, withT3Db } from '../../t3/db.js';

export interface T3Pr { number: number; url: string; state: string; headBranch: string | null }
export interface T3Thread {
  threadId: string; title: string; branch: string | null; worktreePath: string | null;
  projectTitle: string; workspaceRoot: string; sessionStatus: string | null; lastError: string | null;
  createdAt: string; updatedAt: string; pendingInput: number; pendingApproval: number; claudeSessionId: string | null; prs: T3Pr[];
}
export type T3Result = { ok: true; threads: T3Thread[] } | { ok: false; reason: string };

// PICKER-99: T3 writes `orchestration_v2_*` tables to statev2.sqlite and stopped updating state.sqlite on 2026-10-04.
// PICKER-171: every attempt in a live statev2.sqlite carries `reason: "initial"`, the start marker, so it is not an error.
// BRIEF-243: the failure text of a failed run is `$.failure.message` on its `error` turn item.
const ATTEMPT_START_REASON = 'initial';

/** #1875: the columns `OPEN_THREADS_SQL` selects; the activity sampler reads them from a worker. */
export interface Row {
  thread_id: string; title: string; branch: string | null; worktree_path: string | null; created_at: string; updated_at: string;
  pending_user_input_count: number; pending_approval_count: number; project_title: string; workspace_root: string;
  run_status: string | null; open_subagents: number; attempt_reason: string | null; run_error: string | null; native_session_id: string | null; pull_requests_json: string | null;
}

function failureReason(reason: string | null): string | null {
  return reason === null || reason === '' || reason === ATTEMPT_START_REASON ? null : reason;
}

// A completed run with an open subagent is a parent waiting on its children, which core/work.ts reads as `delegating`.
export function sessionStatusOf(r: Row): 'idle' | 'running' {
  if (r.run_status === null) return 'idle';
  if (!isFinishedRun(r.run_status)) return 'running';
  return r.run_status === 'completed' && r.open_subagents > 0 ? 'running' : 'idle';
}

function lastError(r: Row): string | null {
  return r.run_status === 'failed' ? failureReason(r.run_error) ?? failureReason(r.attempt_reason) : null;
}

function prsFrom(json: string | null): T3Pr[] {
  if (!json) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const prs: T3Pr[] = [];
  for (const entry of parsed as unknown[]) {
    if (!entry || typeof entry !== 'object' || !('number' in entry) || typeof entry.number !== 'number') continue;
    if (!('url' in entry) || typeof entry.url !== 'string') continue;
    let state = 'unknown';
    let headBranch: string | null = null;
    const snap = 'snapshot' in entry ? entry.snapshot : null;
    if (snap && typeof snap === 'object') {
      if ('state' in snap && typeof snap.state === 'string') state = snap.state;
      if ('headBranch' in snap && typeof snap.headBranch === 'string') headBranch = snap.headBranch;
    }
    prs.push({ number: entry.number, url: entry.url, state, headBranch });
  }
  return prs;
}

export function readT3Threads(dbPath: string, workspaceRoot?: string): T3Result {
  if (!fs.existsSync(dbPath)) return { ok: false, reason: `no T3 state at ${dbPath}` };
  try {
    const rows = withT3Db(dbPath, (db) => queryOpenThreads(db, workspaceRoot ?? null)) as unknown as Row[];
    return {
      ok: true,
      threads: rows.map((r) => ({
        threadId: r.thread_id, title: r.title, branch: r.branch, worktreePath: r.worktree_path,
        projectTitle: r.project_title, workspaceRoot: r.workspace_root,
        sessionStatus: sessionStatusOf(r),
        lastError: lastError(r), createdAt: r.created_at, updatedAt: r.updated_at, pendingInput: r.pending_user_input_count,
        pendingApproval: r.pending_approval_count, claudeSessionId: r.native_session_id,
        prs: prsFrom(r.pull_requests_json),
      })),
    };
  } catch (err) {
    return { ok: false, reason: String(err) };
  }
}
