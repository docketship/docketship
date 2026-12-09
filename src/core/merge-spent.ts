// docketship#2869: which `auto-merge` record at a head sha ends the merge lane's offers for that sha. Pure.

import type { AutomationRecord } from './model.js'

const CHECKS_FAILING = /\bhas checks failing$/

/** True for the `MergeRefusedError` message `checkOpen` (src/github-writes/merge-pr.ts) throws when a check is red at the re-read. */
export const isChecksFailing = (message: string): boolean => CHECKS_FAILING.test(message)

/** A merge that failed on red checks is offered again at the same sha, this many failures at most. */
const MAX_CHECKS_FAILING_ATTEMPTS = 3

/**
 * The record that spends `headSha`, or null while the lane may offer it. A `sent` or `ok` record (null value) and every failure except
 * `has checks failing` spend the sha at once. A `has checks failing` failure spends it only at the third: the candidate rule already
 * requires the snapshot checks to read success, so a sha whose checks turned green gets another attempt and a check that stays red cannot loop.
 * docketship#3477: `checksAt` is the time of the newest check status at the sha (`PrSnapshot.checksAt`). A `has checks failing` record older than it
 * does not count: `docketship/done-when` posts a new status on the same sha when it reruns, so a sha goes from red to green with no new commit.
 * A missing or unparseable `checksAt` counts every record, as before.
 * docketship#4067: `clearedAt` is the time of the newest `heal:merge-cause-cleared` record at the sha; a refusal recorded at or before it is ignored.
 */
export function spentMergeRecord(automation: readonly AutomationRecord[], headSha: string, checksAt?: string | null, clearedAt?: string | null): AutomationRecord | null {
  const statusAt = checksAt == null ? Number.NaN : Date.parse(checksAt)
  let checksFailing = 0
  let latest: AutomationRecord | null = null
  for (const r of automation) {
    if (r.rule !== 'auto-merge' || r.key !== headSha) continue
    // docketship#4067: a refusal at or before the hub's `heal:merge-cause-cleared` record at this sha names a cause that no longer holds.
    if (clearedAt != null && r.value !== null && r.at <= clearedAt) continue
    if (r.value === null || !isChecksFailing(r.value)) return r
    if (statusAt > Date.parse(r.at)) continue
    checksFailing++
    if (latest === null || r.at >= latest.at) latest = r
  }
  return checksFailing >= MAX_CHECKS_FAILING_ATTEMPTS ? latest : null
}

/**
 * docketship#3490: the failed `auto-merge` attempts recorded at `headSha`: the "after N tries" a spent merge names. A `sent` or `ok` record (null value) is no failed try.
 * With `checksAt` (docketship#3477) a `has checks failing` record older than the newest check status is skipped, as `spentMergeRecord` skips it.
 */
export function mergeTries(automation: readonly AutomationRecord[], headSha: string, checksAt?: string | null): number {
  const statusAt = checksAt == null ? Number.NaN : Date.parse(checksAt)
  return automation.filter((r) => r.rule === 'auto-merge' && r.key === headSha && r.value !== null && !(isChecksFailing(r.value) && statusAt > Date.parse(r.at))).length
}
