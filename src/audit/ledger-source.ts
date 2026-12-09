// docketship#824: failed rule attempts from the bridge's row log (#2132: the shared state store, or `state.db`), read-only. `subject` is `owner/repo#N`.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readRowLog, type RowLogStoreIo } from './row-log-source.js'
import type { AuditWindow, LedgerFailure } from './types.js'

export function defaultLedgerPath(): string {
  return join(homedir(), '.local', 'state', 'docketship', 'picker.db')
}

export async function readLedgerFailures(repo: string, window: AuditWindow, dbPath = defaultLedgerPath(), io: RowLogStoreIo = {}): Promise<LedgerFailure[]> {
  const found = await readRowLog(dbPath, { since: window.since, until: window.until, subjectPrefix: `${repo}#` }, io)
  return found
    .filter(({ entry }) => entry.kind === 'attempt' && entry.entry.outcome === 'failed')
    .map(({ subject, entry }) => {
      const { rule, action } = entry.entry
      // An entry with neither field still counts as a failure of its layer.
      return { rule: typeof rule === 'string' ? rule : typeof action === 'string' ? action : entry.layer, subject, at: entry.at }
    })
}
