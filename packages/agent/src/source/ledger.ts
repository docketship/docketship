// Row lifecycle (reqts/row-lifecycle.md §2, §7): the ledger snapshot the core derives rows from. Launch records and automation
// records come from their tables; an adopted binding comes from a `launch` row of kind `adopted` or a `thread_subject` row.
// Snoozes come from the `snooze` table (#315).
import { LaunchRecordSchema, type LaunchRecord, type LedgerSnapshot } from '../../../../src/core/model.js';
import { createLedger } from '../../../../src/launch/ledger.js';
import type { SnapshotStore } from '../../../../src/producer/runtime/storage.js';

type Warn = (message: string) => void;

const LAUNCH_COLUMNS = `thread_id, subject_key, kind, command_id, attempts, branch, created_at, attempted_at, sent_at, step, error_code, error_text, dismissed_at, json_extract(args_json, '$.overrides.autostart') AS autostart, json_extract(args_json, '$.overrides.environmentId') AS environment_id, CASE WHEN kind = 'cleanup' THEN json_extract(args_json, '$.overrides.cleanup') END AS cleanup`;

/** docketship#838, #4313: the story keys a cleanup launch's args list (`overrides.cleanup[].key`) and the problem each row showed (`.problem`, empty when absent), in that order; null when the args hold no key. */
function coversOf(json: unknown): { covers: string[]; coverProblems: string[] } | null {
  if (typeof json !== 'string') return null;
  try {
    const rows: unknown = JSON.parse(json);
    if (!Array.isArray(rows)) return null;
    const keyed = rows.flatMap((r: unknown) => (typeof r === 'object' && r !== null && 'key' in r && typeof r.key === 'string' ? [{ key: r.key, problem: 'problem' in r && typeof r.problem === 'string' ? r.problem : '' }] : []));
    return keyed.length === 0 ? null : { covers: keyed.map((k) => k.key), coverProblems: keyed.map((k) => k.problem) };
  } catch {
    return null;
  }
}

/** A launch row that fails `LaunchRecordSchema` is skipped and reported with its thread id and the field names; the other rows still read. A table that cannot be read throws. */
function readLaunchRows(db: SnapshotStore, warn: Warn): LaunchRecord[] {
  const launches: LaunchRecord[] = [];
  for (const row of db.prepare(`SELECT ${LAUNCH_COLUMNS} FROM launch ORDER BY created_at, thread_id`).all()) {
    const cover = coversOf(row.cleanup);
    const parsed = LaunchRecordSchema.safeParse({
      threadId: row.thread_id,
      subjectKey: row.subject_key,
      kind: row.kind,
      commandId: row.command_id,
      attempts: row.attempts,
      branch: row.branch,
      createdAt: row.created_at,
      attemptedAt: row.attempted_at,
      sentAt: row.sent_at,
      step: row.step,
      errorCode: row.error_code,
      errorText: row.error_text,
      dismissedAt: row.dismissed_at,
      // docketship#746: SQLite reads JSON `true` as 1.
      ...(row.autostart === 1 ? { autostart: true } : {}),
      ...(cover === null ? {} : cover),
      // #896: a remote launch names its environment; `local` and an absent name read as local.
      ...(typeof row.environment_id === 'string' && row.environment_id !== 'local' ? { environmentId: row.environment_id } : {}),
    });
    if (parsed.success) {
      launches.push(parsed.data);
      continue;
    }
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))].join(', ');
    warn(`ledger: launch row ${String(row.thread_id)} skipped, invalid field: ${fields}`);
  }
  return launches;
}

function readThreadSubjects(db: SnapshotStore): Record<string, string> {
  const adopted: Record<string, string> = {};
  for (const row of db.prepare('SELECT thread_id, subject_key FROM thread_subject').all()) {
    if (typeof row.thread_id === 'string' && typeof row.subject_key === 'string') adopted[row.thread_id] = row.subject_key;
  }
  return adopted;
}

/**
 * The ledger the automation runtime acts on. A table that cannot be read throws: an empty history would make `due()` re-send every
 * once-only action, so the refresh fails (it logs) and sends nothing.
 */
export function readLedger(db: SnapshotStore, warn: Warn = (message) => console.warn(message)): LedgerSnapshot {
  const launches: LaunchRecord[] = [];
  const adopted: Record<string, string> = {};
  for (const record of readLaunchRows(db, warn)) {
    // An adopted record binds a thread to a subject; read as a launch it would wait on a thread T3 may no longer list and turn into `failed: not-listed`.
    if (record.kind === 'adopted') adopted[record.threadId] = record.subjectKey;
    else launches.push(record);
  }
  Object.assign(adopted, readThreadSubjects(db));
  const ledger = createLedger(db);
  return { launches, adopted, snoozes: ledger.snoozes(), automation: ledger.automation() };
}
