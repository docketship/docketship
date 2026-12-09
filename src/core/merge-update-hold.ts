// docketship#5280 (reqts/merge-press-behind-base.md, "Merge lane"): a base that requires up-to-date branches takes one branch update at a time. After the lane updates a PR's branch, no other PR of that base is
// offered while the updated head runs its checks, because each merge of another PR would put the updated PR behind again and rerun its checks. Pure.

import { readyChecks } from './checks.js'
import type { AutomationRecord, CheckTiers, PrSnapshot, SubjectKey } from './model.js'

/** The `merge-updated` rule: the hub's merge effect writes one when GitHub accepted the lane's `update-branch`. Its key is the head the lane offered, its thread id the PR row. */
export const MERGE_UPDATED_RULE = 'merge-updated'

/** How long a lane-updated PR holds its base. A head whose checks never finish, or whose update never lands, stops holding the repo after this. */
const UPDATE_HOLD_MS = 60 * 60_000

/** The PR that holds a base, and why a PR it holds waits. */
interface UpdateHold {
  pr: PrSnapshot
  /** The head sha the lane offered when it updated the branch. */
  offeredHead: string
  /** True while the PR's head is still the offered one: GitHub has not moved the branch yet. */
  moving: boolean
}

/** The map key of a base: `<repo>#<base ref>`, lower-cased. */
export const baseKeyOf = (repo: string, baseRef: string): string => `${repo.toLowerCase()}#${baseRef}`

/** The newest `merge-updated` record of each PR row. */
function newestUpdates(automation: readonly AutomationRecord[]): Map<SubjectKey, AutomationRecord> {
  const newest = new Map<SubjectKey, AutomationRecord>()
  for (const record of automation) {
    if (record.rule !== MERGE_UPDATED_RULE || record.key === null) continue
    const held = newest.get(record.threadId)
    if (held === undefined || record.at > held.at) newest.set(record.threadId, record)
  }
  return newest
}

/** The PR rows whose branch the lane updated within {@link UPDATE_HOLD_MS} and whose head has moved off the offered sha: the updated head the lane offers first once it reads green. */
export function updatedHeads(prs: readonly PrSnapshot[], automation: readonly AutomationRecord[], now: Date): Set<SubjectKey> {
  const newest = newestUpdates(automation)
  return new Set(prs.flatMap((pr) => { const record = newest.get(pr.key); return record !== undefined && pr.headSha !== null && pr.headSha !== record.key && now.getTime() - Date.parse(record.at) < UPDATE_HOLD_MS ? [pr.key] : [] }))
}

/**
 * The holds in force at `now`, by base. A PR holds its base while it is open, the newest `merge-updated` record of its row is under {@link UPDATE_HOLD_MS} old, and its head either has not moved off
 * the offered sha or reads `pending` under the repo's check tiers. A green head ends the hold (the PR itself is a candidate, offered first); a red head, a merge and a close end it too, the last two
 * because the PR is no longer in `prs`. When two PRs of one base hold it, the one updated first keeps it.
 */
export function updateHolds(prs: readonly PrSnapshot[], automation: readonly AutomationRecord[], tiersOf: (repo: string) => CheckTiers | undefined, now: Date): Map<string, UpdateHold> {
  const newest = newestUpdates(automation)
  const holds = new Map<string, { hold: UpdateHold; at: string }>()
  for (const pr of prs) {
    const record = newest.get(pr.key)
    if (record === undefined || record.key === null || pr.headSha === null) continue
    if (now.getTime() - Date.parse(record.at) >= UPDATE_HOLD_MS) continue
    const moving = pr.headSha === record.key
    if (!moving && readyChecks(pr, tiersOf(pr.repo)) !== 'pending') continue
    const base = baseKeyOf(pr.repo, pr.baseRef)
    const held = holds.get(base)
    if (held === undefined || record.at < held.at) holds.set(base, { hold: { pr, offeredHead: record.key, moving }, at: record.at })
  }
  return new Map([...holds].map(([base, { hold }]) => [base, hold]))
}

/** Why a PR of a held base waits. */
export const updateHoldReason = (hold: UpdateHold): string => `#${hold.pr.number} has an updated branch whose checks are running; one branch update at a time`

/** Why the PR that holds the base waits itself, while GitHub has not moved its head. */
export const UPDATING_REASON = 'its branch is updating: GitHub has not moved its head yet'
