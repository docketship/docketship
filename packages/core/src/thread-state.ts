// threadState: a subject's thread `Work` from the ordered rows. Pure: no I/O, no clock read; `now` is an argument.
import type { Work } from '../../../src/core/model.ts'
import { THREAD_ROWS, type ThreadFactsInput, type ThreadRow, type ThreadStateName } from './thread-rows.ts'

export interface ThreadEvaluation {
  /** The first row that matched. */
  row: ThreadRow;
  work: Work;
}

/** Walks the rows in order and keeps the first match. The last row always matches. */
export function evaluateThread(facts: ThreadFactsInput, now: Date): ThreadEvaluation {
  for (const row of THREAD_ROWS) {
    const work = row.when(facts, now)
    if (work !== null) return { row, work }
  }
  throw new Error('no thread row matched; the last row always matches')
}

/** Equals `work({ ...facts, now })` in src/core/work.ts. */
export const threadState = (facts: ThreadFactsInput, now: Date): Work => evaluateThread(facts, now).work

/** The state name for a `Work`. */
export function threadStateName(w: Work): ThreadStateName {
  switch (w.kind) {
    case 'none': return 'None'
    case 'unknown': return 'Unknown'
    case 'failed': return 'LaunchFailed'
    case 'starting': return w.listed ? 'Starting' : 'Launching'
    case 'asking': return 'Asking'
    case 'working': return 'Working'
    case 'delegating': return 'Delegating'
    case 'stalled': return w.why === 'no-first-reply' ? 'StalledFirstReply' : 'StalledQuiet'
    case 'ended': {
      const e = w.ending
      switch (e.kind) {
        case 'claims-done': return e.source === 'report' ? 'ReportedDone' : 'ClaimsDone'
        case 'question': return e.parked === true ? 'Parked' : 'Question'
        case 'waiting-on': return e.source === 'report' ? 'ReportedWaiting' : 'Waiting'
        case 'silent': return 'Silent'
        case 'missing': return 'Missing'
        case 'errored': return e.reason === 'quota' ? 'ErroredQuota' : 'Errored'
        case 'question-cancelled': return 'QuestionCancelled'
        case 'worktree-missing': return 'WorktreeMissing'
      }
    }
  }
}
