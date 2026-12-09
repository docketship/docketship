import { DEFAULT_BUDGETS, listedDeadlineMs, type LaunchFailureCode, type LaunchRecord } from '../core/model.js'

/** reqts/row-lifecycle.md §5.2: how long T3 has to list a launched thread, counted from the send of `launchThread` (#530). */
export const LISTED_DEADLINE_MS = DEFAULT_BUDGETS.listedMs

/** #530: how long steps 4 and 5 may run before `launchThread` is sent; an attempt that never sends reads `not-listed` this long after it began. */
export const UNSENT_DEADLINE_MS = DEFAULT_BUDGETS.unsentMs

/** The instant a launch T3 does not list turns `failed: not-listed`. */
export function listedDeadline(record: LaunchRecord): number {
  return listedDeadlineMs(record, DEFAULT_BUDGETS)
}

/** The slice of a T3 shell thread a launch's phase reads. */
export interface ListedThread {
  id: string
  archivedAt?: string | null | undefined
  settledAt?: string | null | undefined
}

/**
 * A launch's phase, derived from its record plus what T3 lists (never stored).
 * `starting` is any launch whose thread is current: the first-reply and stall deadlines belong to the row core (#310), not here.
 */
export type LaunchPhase =
  | { kind: 'starting'; listed: boolean }
  | { kind: 'failed'; code: LaunchFailureCode; text: string }
  | { kind: 'ended' }

/** `shell` is null before the bridge has read T3 once; no deadline passes without a read. */
export function launchPhase(record: LaunchRecord, shell: ReadonlyMap<string, ListedThread> | null, nowMs: number): LaunchPhase {
  if (record.errorCode !== null) return { kind: 'failed', code: record.errorCode, text: record.errorText ?? '' }
  if (shell === null) return { kind: 'starting', listed: false }
  const thread = shell.get(record.threadId)
  if (thread !== undefined) {
    // #320, #285: a settled or archived thread is no longer running, so the row reads its pushed state and a new launch is admitted.
    return (thread.archivedAt ?? null) !== null || (thread.settledAt ?? null) !== null ? { kind: 'ended' } : { kind: 'starting', listed: true }
  }
  // An adopted thread was running before docketship recorded it; absent from T3 means it is gone, not that a launch failed.
  if (record.kind === 'adopted') return { kind: 'ended' }
  if (nowMs >= listedDeadline(record)) {
    const sent = record.sentAt !== null
    return {
      kind: 'failed',
      code: 'not-listed',
      text: sent
        ? `T3 did not list thread ${record.threadId} within ${LISTED_DEADLINE_MS / 1000} s of the launch`
        : `the launch of thread ${record.threadId} did not reach T3 within ${UNSENT_DEADLINE_MS / 1000} s`,
    }
  }
  return { kind: 'starting', listed: false }
}
