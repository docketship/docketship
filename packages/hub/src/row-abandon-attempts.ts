// docketship#4213, reqts/parallel-attempts.md, "State machine": a budget refusal on a story with a `running` attempt group stores `abandoned` with reason `budget`.
// The hub calls this before it writes the park: after the park the attempts' runs are refused or interrupted, and the group would read comparing or all-failed.
// The decision goes on every attempt's launch record, so one a later relaunch replaces leaves it on the others. A comparing or kept group is left as it is. No PR closes.
import { attemptOf } from '../../../src/core/attempt-launch.ts'
import { attemptRowsRunning } from '../../../src/core/attempt-group.ts'
import type { LaunchRecord } from '../../../src/core/model.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import type { RowWrites } from './row-writes.ts'

export interface AbandonAttemptsDeps {
  /** The row as a derive reads it now (`rows.fresh`). */
  fresh(id: string): Promise<PageRow>
  /** The ledger's launch records, the hub's own and other bridges'. */
  launches(): readonly LaunchRecord[]
  /** Absent on a read-only hub, which parks nothing. */
  writes: Pick<RowWrites, 'abandonAttempt'> | undefined
  now(): Date
  log?: ((message: string) => void) | undefined
}

/** Takes the `story:owner/repo#N` key a budget stopped, in any case. It never throws: a decision that cannot be stored is logged, and the park goes on. */
export const createAbandonAttemptsOnBudgetStop = (deps: AbandonAttemptsDeps) => async (story: string): Promise<void> => {
  const writes = deps.writes
  if (writes === undefined) return
  try {
    const launches = deps.launches()
    const ofStory = launches.flatMap((launch) => {
      const attempt = attemptOf(launch)
      return attempt !== null && attempt.story.toLowerCase() === story.toLowerCase() ? [{ launch, attempt }] : []
    })
    // A story that never started attempts costs no derive.
    const key = ofStory[0]?.attempt.story
    if (key === undefined) return
    const rows = (await deps.fresh(encodeURIComponent(key))).attempts
    if (rows === undefined) return
    const members = rows.flatMap((row) => {
      const held = ofStory.find((m) => m.launch.threadId === row.threadId)
      return held === undefined ? [] : [{ row, ...held }]
    })
    if (members.some((m) => m.attempt.abandoned !== undefined)) return
    if (!attemptRowsRunning(rows, (threadId) => members.some((m) => m.launch.threadId === threadId && m.launch.errorCode !== null))) return
    const abandoned = { at: deps.now().toISOString(), reason: 'budget' as const }
    for (const { row } of members) {
      if (!(await writes.abandonAttempt(row.subject, row.threadId, abandoned))) deps.log?.(`story budget: ${row.subject} holds no stored launch of thread ${row.threadId}; abandoned was not stored on it`)
    }
  } catch (error) {
    deps.log?.(`story budget: the attempt group of ${story} was not stored as abandoned: ${errorMessage(error)}`)
  }
}
