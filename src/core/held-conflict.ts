// docketship#4323: a held PR whose head conflicts with its base has two ways out, a Fix thread and a rebase message to the thread that asked about the hold.
// The Fix scan owns the row while it owes the head sha a Fix, and the message goes only once it owes none, so the two never run on one branch. Pure: no I/O.
import type { AutomationRecord, PrSnapshot, SubjectKey } from './model.js'
import { processOnlyChecks } from './process-checks.js'

/** docketship#1604: the `fix` record value of a launch whose head read red with `conflict` only. */
export const FIX_CONFLICT_ONLY = 'conflict'

/**
 * True while the Fix scan owes this held, conflicting head sha a Fix. A conflict-only head is owed one conflict-only Fix, whatever other relaunch the sha has had.
 * A head also red on a check shares the sha's one relaunch.
 */
export function heldConflictFixOwed(records: readonly AutomationRecord[], key: SubjectKey, headSha: string, conflictOnly: boolean): boolean {
  return !records.some((r) => r.threadId === key && r.key === headSha && (conflictOnly ? r.rule === 'fix' && r.value === FIX_CONFLICT_ONLY : r.rule === 'fix-relaunch'))
}

/**
 * True when a Fix on this red head has only the rebase to do: no stale status, no queue ejection (docketship#3983), no batch blame (docketship#4085), and no failing check, or (docketship#4329) only failing checks that wait on a person (`skip`, the repo's `fix.skip_checks`).
 * The Fix scan's cap and the held rebase message read it alike, so the two agree on what the head is owed.
 */
export const isConflictOnly = (why: ReadonlyArray<string>, pr: Pick<PrSnapshot, 'failingChecks'> | undefined, skip: readonly string[]): boolean =>
  !why.includes('stale-status') && !why.includes('queue-ejected') && !why.includes('batch-failed') && (!why.includes('checks') || (pr !== undefined && processOnlyChecks(pr, skip) !== null))
