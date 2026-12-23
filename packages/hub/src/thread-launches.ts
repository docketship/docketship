// docketship#316: the shared `launch` set keeps the newest launch of a subject, so a second launch on a PR replaces the first thread's record. `putSharedLaunch` also writes one `thread-launch` record
// per thread, which the settle rules read to know who started a thread. This pass runs once per hub start. It fills the records of open threads launched before the set existed, from the row log's
// accepted presses, which name the thread each one started, and it drops the records of threads that no longer need one, so the set stays about as long as the list of open threads.
import type { LaunchKind, LaunchRecord, ThreadFacts, ThreadLaunch } from '../../../src/core/model.ts'
import { subjectOf } from '../../../src/core/work.ts'
import { deleteThreadLaunches, putThreadLaunch, readThreadLaunches } from '../../../src/launch/shared-ledger.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { SweepLogEntry } from '../../../src/core/closed-sweep.ts'
import { rowLogSubjectOf } from './rows/row-log.ts'

/** A record of a thread no machine reports is kept this long: a new launch is recorded before its machine reports the thread. */
const UNREPORTED_MS = 14 * 24 * 60 * 60_000

/** The verbs whose launch record carries `autostart` when autostart pressed them, with the kind each one records. Any other verb proves nothing about who started the thread. */
const KIND_OF_OP: ReadonlyMap<unknown, LaunchKind> = new Map([['start', 'start'], ['start-new', 'start'], ['retry', 'start'], ['fix', 'fix'], ['review', 'review'], ['verify', 'verify'], ['thread-on-this', 'thread']])

export interface ThreadLaunchDeps {
  store: Pick<StateStore, 'getRecords' | 'getAllRecords' | 'putRecords' | 'deleteRecords'>
  threads: readonly ThreadFacts[]
  /** The launches the ledger holds; a thread one of them names needs no restored record. */
  launches: readonly Pick<LaunchRecord, 'threadId'>[]
  /** The row log of a log subject (`rowLogSubjectOf`): a story or epic goes without its kind, a PR with it. */
  rowLog: (logSubject: string) => Promise<readonly SweepLogEntry[]>
  now: () => Date
  warn: (message: string) => void
}

/** The launch kind when autostart alone started the thread, by every accepted press the log says started or opened it; null when a person pressed one, or the log does not say. */
function autostartKind(entries: readonly SweepLogEntry[], threadId: string): LaunchKind | null {
  const mine = entries.filter((e) => e.layer === 'action' && e.entry.outcome === 'accepted' && e.entry.resultThreadId === threadId)
  const byAutostart = mine.every(({ entry }) => entry.actor === 'autostart' && typeof entry.args === 'object' && entry.args !== null && 'autostart' in entry.args && entry.args.autostart === true && KIND_OF_OP.has(entry.op))
  return byAutostart ? (KIND_OF_OP.get(mine[0]?.entry.op) ?? null) : null
}

const isOpen = (t: ThreadFacts): boolean => t.settledAt === null && t.archivedAt === null && t.deletedAt === null

/** Restores the missing records and drops the ones no open thread needs. A log that cannot be read warns and leaves its thread without a record, so the settle rules keep holding that thread. */
export async function syncThreadLaunches(deps: ThreadLaunchDeps): Promise<{ restored: number; dropped: number }> {
  const kept = await readThreadLaunches(deps.store)
  const threadOf = new Map(deps.threads.map((t) => [t.threadId, t]))
  const stale = kept.filter((l) => {
    const thread = threadOf.get(l.threadId)
    return thread === undefined ? deps.now().getTime() - Date.parse(l.createdAt) >= UNREPORTED_MS : !isOpen(thread)
  })
  if (stale.length > 0) await deleteThreadLaunches(deps.store, stale.map((l) => l.threadId))

  const known = new Set([...kept, ...deps.launches].map((l) => l.threadId))
  let restored = 0
  for (const thread of deps.threads) {
    const subject = subjectOf(thread.threadId)
    if (subject === null || !isOpen(thread) || known.has(thread.threadId)) continue
    try {
      const kind = autostartKind(await deps.rowLog(rowLogSubjectOf(subject)), thread.threadId)
      if (kind === null) continue
      const record: ThreadLaunch = { threadId: thread.threadId, subjectKey: subject, kind, createdAt: thread.createdAt, autostart: true }
      await putThreadLaunch(deps.store, record)
      restored += 1
    } catch (error) {
      deps.warn(`hub: the launch record of thread ${thread.threadId} was not restored: ${errorMessage(error)}`)
    }
  }
  return { restored, dropped: stale.length }
}
