// INBOX-11: the `thread_subject` table of picker.db, written and read by tests. Production reads it only through the ledger's adopt SQL (src/launch/ledger.ts) and the agent's ledger source.
import type { SnapshotStore } from '../../src/producer/runtime/storage.js'

/** Records that `threadId` works on `subjectKey`. */
export function writeThreadSubject(db: SnapshotStore, threadId: string, subjectKey: string, createdAt: string): void {
  db.prepare(
    `INSERT INTO thread_subject (thread_id, subject_key, created_at) VALUES (?, ?, ?)
     ON CONFLICT(thread_id) DO UPDATE SET subject_key = excluded.subject_key`,
  ).run(threadId, subjectKey, createdAt)
}

/** Ids of the threads linked to any of `subjectKeys`, newest first. */
export function threadIdsForSubjects(db: SnapshotStore, subjectKeys: string[]): string[] {
  if (subjectKeys.length === 0) return []
  const placeholders = subjectKeys.map(() => '?').join(', ')
  const rows = db.prepare(`SELECT thread_id FROM thread_subject WHERE subject_key IN (${placeholders}) ORDER BY created_at DESC, rowid DESC`).all(...subjectKeys)
  return rows.flatMap((row) => (typeof row.thread_id === 'string' ? [row.thread_id] : []))
}
