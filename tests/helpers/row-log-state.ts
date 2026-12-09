// #2132: a `state.db` holding row log entries, written the way the bridge writes the shared store (packages/hub/src/rows/shared-row-log.ts): one stream per
// subject and layer, and an index of the subjects. The read-only commands open it beside the picker.db a test names.
import { join } from 'node:path'
import { ROW_LOG_SUBJECT_SET } from '../../packages/hub/src/rows/shared-row-log.js'
import { createSqliteStateStore } from '../../src/state/sqlite-state-store.js'

export interface SeedEntry {
  subject: string
  layer: 'core' | 'action' | 'automation'
  kind: 'transition' | 'attempt'
  at: string
  entry: Record<string, unknown>
}

/** Creates `<dir>/state.db` with `entries` in it (an empty log when none). */
export async function writeRowLogState(dir: string, entries: readonly SeedEntry[] = []): Promise<void> {
  const store = createSqliteStateStore({ path: join(dir, 'state.db') })
  try {
    for (const { subject, layer, kind, at, entry } of entries) await store.append(`rowlog:${layer}:${subject}`, { at, kind, layer, entry })
    if (entries.length > 0) await store.putRecords(ROW_LOG_SUBJECT_SET, Object.fromEntries(entries.map((e) => [e.subject, e.at])))
  } finally {
    await store.close()
  }
}
