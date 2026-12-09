// A statev2.sqlite fixture (PICKER-99): the tables T3 writes since 2026-10-04.
import { createRequire } from 'node:module';
import { createT3AsBuilt } from '../../../helpers/t3-projection.js'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export interface FixtureThread {
  id: string; title: string; branch?: string; worktree?: string; updatedAt?: string;
  createdAt?: string;
  /** Run statuses in ordinal order, oldest first; the last one decides the thread's status. */
  runs?: string[];
  /** The `reason` on the newest run's attempt (`payload_json`); omit for a run with no attempt row. */
  attemptReason?: string;
  /** Failure text per run ordinal (1-based), written as an `error` turn item with `payload_json.failure.message`. */
  runErrors?: Record<number, string>;
  /** Status of each subagent row the thread spawned, in `orchestration_v2_projection_subagents`. */
  subagents?: string[];
  pendingInput?: number; pendingApproval?: number; archived?: boolean; deleted?: boolean;
  /** The Claude session id (`nativeThreadRef.nativeId` of the thread's provider thread); `null` for none. */
  resume?: string | null;
  prs?: { number: number; url: string; state: string; headBranch?: string }[];
}

export function buildT3Fixture(file: string, workspaceRoot: string, threads: FixtureThread[]): void {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL')
  createT3AsBuilt(db)
  const now = '2026-10-08T12:00:00.000Z';
  db.prepare(`INSERT INTO projection_projects VALUES ('p1','demo',?, '[]', ?, ?, NULL)`).run(workspaceRoot, now, now);
  for (const t of threads) {
    const payload = {
      branch: t.branch ?? null, worktreePath: t.worktree ?? null,
      pullRequests: (t.prs ?? []).map((pr) => ({
        host: 'github.com', repository: 'o/r', number: pr.number, url: pr.url, source: 'agent', linkedAt: now,
        snapshot: { state: pr.state, headBranch: pr.headBranch ?? t.branch },
      })),
    };
    db.prepare(`INSERT INTO orchestration_v2_projection_threads VALUES (?, 'p1', ?, ?, ?, ?, ?, ?)`)
      .run(t.id, t.title, t.createdAt ?? now, t.updatedAt ?? now, t.archived ? now : null, t.deleted ? now : null, JSON.stringify(payload));
    (t.runs ?? []).forEach((status, i) => {
      db.prepare(`INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, '{}')`).run(`${t.id}-run-${i + 1}`, t.id, i + 1, status, now);
    });
    const runs = t.runs ?? [];
    if (t.attemptReason !== undefined && runs.length > 0) {
      const runId = `${t.id}-run-${runs.length}`;
      db.prepare(`INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, ?, 1, ?, ?)`)
        .run(`${runId}-attempt-1`, t.id, runId, runs[runs.length - 1]!, JSON.stringify({ attemptOrdinal: 1, reason: t.attemptReason }));
    }
    for (const [ordinal, message] of Object.entries(t.runErrors ?? {})) {
      const runId = `${t.id}-run-${ordinal}`;
      db.prepare(`INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, 1, 'error', 'failed', ?, ?)`).run(
        `${runId}-error`, t.id, runId, now,
        JSON.stringify({ type: 'error', title: 'Usage limit reached', failure: { class: 'usage_limit', message, code: 'api_error_429', retryable: true, resetAt: null } }),
      );
    }
    (t.subagents ?? []).forEach((status, i) => {
      db.prepare(`INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, NULL)`).run(`${t.id}-sub-${i + 1}`, t.id, status);
    });
    for (let i = 0; i < (t.pendingInput ?? 0); i++) {
      db.prepare(`INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, 'user_input', 'pending', ?, '{}')`).run(`${t.id}-in-${i}`, t.id, now);
    }
    for (let i = 0; i < (t.pendingApproval ?? 0); i++) {
      db.prepare(`INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, 'approval', 'pending', ?, '{}')`).run(`${t.id}-ap-${i}`, t.id, now);
    }
    db.prepare(`INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, 'user_input', 'resolved', ?, '{}')`).run(`${t.id}-done`, t.id, now);
    if (t.resume !== null) {
      db.prepare(`INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, 'idle', 1, ?, ?)`)
        .run(`pt-${t.id}`, t.id, now, JSON.stringify({ nativeThreadRef: { driver: 'claudeAgent', nativeId: t.resume ?? `sess-${t.id}`, strength: 'strong' } }));
    }
  }
  db.close();
}
