// INBOX-11: the picker.db-backed ThreadContext (thread -> subject written to `thread_subject`, history from T3's settled threads). The bridge reads history through
// packages/hub/src/launch-history.ts; tests/integration/thread-on-this.test.ts wires this one into the launcher to check the thread_subject write and the History brief.
import { neighborKeys, subjectKey, type History } from '../../src/templates/context-bundle.js'
import type { ThreadContext } from '../../src/launch/thread-context.js'
import type { SnapshotStore } from '../../src/producer/runtime/storage.js'
import { threadIdsForSubjects, writeThreadSubject } from './thread-subject.js'
import { errorMessage } from '../../src/util/errors.js'

/** INBOX-11: a settled, undeleted T3 thread and its newest finished assistant message. */
export interface SettledThread {
  threadId: string
  title: string
  finalText: string | null
}

export interface SettledThreads {
  /** The settled threads among `threadIds`, newest settle first; `null` when T3's database could not be read. */
  settledThreads(threadIds: string[]): SettledThread[] | null
}

export function createThreadContext(
  db: SnapshotStore,
  t3: SettledThreads,
  warn: (message: string) => void = (message) => console.warn(message),
): ThreadContext {
  let warned = false
  const unavailable = (reason: string): History => {
    if (!warned) {
      warned = true
      warn(`thread history unavailable: ${reason}`)
    }
    return { unavailable: reason }
  }
  return {
    record: (threadId, option, at) => writeThreadSubject(db, threadId, subjectKey(option), at),
    history: (option) => {
      try {
        const ids = threadIdsForSubjects(db, [subjectKey(option), ...neighborKeys(option)])
        const settled = t3.settledThreads(ids)
        return settled ?? unavailable('the T3 database could not be read')
      } catch (error) {
        return unavailable(errorMessage(error))
      }
    },
  }
}
