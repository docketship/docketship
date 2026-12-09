// docketship#3339: moves the old repo slug to the new one in the shared state store. Keys and record sets are renamed and their values rewritten. A lease or claim (a key with a
// time left) expires on its own, and a log is append-only history, so both stay as written; the report names them under `history`. The count per family is the number of keys or
// records that changed (a dry run counts them and writes nothing), so a second apply reports an empty `families`.
import { renameText, renameValue, type SlugPair } from '../core/repo-rename.js'
import { ROW_LOG_SUBJECT_SET, renameRowLogSubjects } from '../../packages/hub/src/rows/shared-row-log.js'
import { LOG_FROM_START, type StateStore } from './state-store.js'

interface StateRenameReport {
  /** `key <name>` and `set <name>`: how many keys or records the apply moved or rewrote. */
  families: Record<string, number>
  /** `lease <name>` and `log <name>`: how many leases, or log entries naming the slug (every entry of a log whose own name holds it), stay as written. */
  history: Record<string, number>
}

const RECORD_BATCH = 500
const LOG_PAGE = 1000

/** A family name with the slug shown as `<repo>`, issue and PR numbers as `N`, and a thread id in a thread stream as `<id>`, so thousands of stories fold into one line. */
function familyOf(name: string, pair: SlugPair): string {
  return renameText(name, { from: pair.from, to: '<repo>' }).replace(/#\d+/g, '#N').replace(/^(journal:thread:).+$/, '$1<id>')
}

function bump(counts: Record<string, number>, family: string, by = 1): void {
  if (by > 0) counts[family] = (counts[family] ?? 0) + by
}

export async function renameStateStore(store: StateStore, pair: SlugPair, opts: { apply: boolean; warn?: (message: string) => void }): Promise<StateRenameReport> {
  const report: StateRenameReport = { families: {}, history: {} }
  const found = await store.inventory()

  // The row log keeps one stream per subject. `renameRowLogSubjects` (docketship#2204) copies each stream to the new subject and moves the subject index, so `explain` reads one history.
  const renamedSubject = (subject: string): string | null => {
    const next = renameText(subject, pair)
    return next === subject ? null : next
  }
  const subjects = Object.keys(await store.getAllRecords(ROW_LOG_SUBJECT_SET)).filter((subject) => renamedSubject(subject) !== null).length
  bump(report.families, 'row log subjects', subjects)
  if (opts.apply && subjects > 0) await renameRowLogSubjects(store, renamedSubject, opts.warn ?? (() => undefined))

  for (const { key, ttlMs } of found.keys) {
    if (ttlMs !== null) {
      if (renameText(key, pair) !== key) bump(report.history, `lease ${familyOf(key, pair)}`)
      continue
    }
    const nextKey = renameText(key, pair)
    const value = await store.get(key)
    if (value === undefined) continue
    const next = renameValue(value, pair)
    if (nextKey === key && !next.changed) continue
    bump(report.families, `key ${familyOf(key, pair)}`)
    if (!opts.apply) continue
    await store.set(nextKey, next.value)
    if (nextKey !== key) await store.delete(key)
  }

  for (const set of found.sets) {
    if (set === ROW_LOG_SUBJECT_SET) continue
    const targetSet = renameText(set, pair)
    const records = await store.getAllRecords(set)
    const moved: Record<string, unknown> = {}
    const gone: string[] = []
    for (const [id, value] of Object.entries(records)) {
      const nextId = renameText(id, pair)
      const next = renameValue(value, pair)
      if (targetSet === set && nextId === id && !next.changed) continue
      moved[nextId] = next.value
      if (targetSet !== set || nextId !== id) gone.push(id)
    }
    const changed = Object.keys(moved).length
    bump(report.families, `set ${familyOf(set, pair)}`, changed)
    if (!opts.apply || changed === 0) continue
    const entries = Object.entries(moved)
    for (let at = 0; at < entries.length; at += RECORD_BATCH) await store.putRecords(targetSet, Object.fromEntries(entries.slice(at, at + RECORD_BATCH)))
    for (let at = 0; at < gone.length; at += RECORD_BATCH) await store.deleteRecords(set, gone.slice(at, at + RECORD_BATCH))
  }

  for (const log of found.logs) {
    const named = renameText(log, pair) !== log
    let cursor = LOG_FROM_START
    let count = 0
    for (;;) {
      const page = await store.readAfter(log, cursor, { count: LOG_PAGE })
      if (page.length === 0) break
      for (const { entry } of page) {
        const text = JSON.stringify(entry)
        if (named || renameText(text, pair) !== text) count += 1
      }
      cursor = page[page.length - 1]!.cursor
    }
    bump(report.history, `log ${familyOf(log, pair)}`, count)
  }
  return report
}
