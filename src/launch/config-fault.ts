// docketship#1686: launch failures that come from T3's or docketship's configuration, not from the work. Such a failure spends no Fix head sha, and a disabled-provider
// rejection pauses automatic launches into its repo. Pure: it reads launch and automation records and the clock value it is handed.
import { CONFIG_FAULT_PAUSE_MS, configBlockOf, isConfigFault } from '../core/config-block.js'
import type { AutomationRecord, LaunchFailureCode, LaunchKind, LaunchRecord, SubjectKey } from '../core/model.js'

export { CONFIG_FAULT_PAUSE_MS, isConfigFault }

/** The `fix` record value of a launch that threw: `failed:<code>` when the launch ledger holds the failure code, else `failed`. */
export const failedValue = (code: LaunchFailureCode | null): string => (code === null ? 'failed' : `failed:${code}`)

/** The failure code of the newest `kind` launch of `subject` attempted at or after `sinceMs`; null when none failed. The launcher rethrows T3's own error, so the code lives only on the record. */
export function failureCodeSince(launches: readonly LaunchRecord[], subject: SubjectKey, kind: LaunchKind, sinceMs: number): LaunchFailureCode | null {
  let newest: LaunchRecord | undefined
  for (const l of launches) {
    if (l.subjectKey !== subject || l.kind !== kind || Date.parse(l.attemptedAt) < sinceMs) continue
    if (newest === undefined || Date.parse(l.attemptedAt) > Date.parse(newest.attemptedAt)) newest = l
  }
  return newest?.errorCode ?? null
}

/**
 * True when the Fix launch for `headSha` ended on a config fault, so no Fix ran and the sha is not spent. The newest `fix` record says `failed:<code>`; a `failed` written before
 * the code was recorded counts when the subject's newest fix launch, attempted at or after the sha's first `fix` record, failed with a config-fault code.
 */
export function fixConfigFaulted(automation: readonly AutomationRecord[], launches: readonly LaunchRecord[], key: SubjectKey, headSha: string): boolean {
  const records = automation.filter((r) => r.rule === 'fix' && r.threadId === key && r.key === headSha)
  const last = records[records.length - 1]
  if (last?.value == null) return false
  if (last.value.startsWith('failed:')) return isConfigFault(last.value.slice('failed:'.length))
  return last.value === 'failed' && isConfigFault(failureCodeSince(launches, key, 'fix', Date.parse(records[0]!.at)))
}

/**
 * docketship#4679: true when {@link fixConfigFaulted} and no earlier launch on `headSha` ran either. A launch writes one `fix` record before its send and a `failed` one when the send fails, so a head with more of the
 * first than of the second had a Fix that ran: it stays one of the PR's CI threads when a later launch on it fails.
 */
export function fixNeverRan(automation: readonly AutomationRecord[], launches: readonly LaunchRecord[], key: SubjectKey, headSha: string): boolean {
  if (!fixConfigFaulted(automation, launches, key, headSha)) return false
  const records = automation.filter((r) => r.rule === 'fix' && r.threadId === key && r.key === headSha)
  const failed = records.filter((r) => r.value !== null && r.value.startsWith('failed')).length
  return records.length - failed <= failed
}

/** A repo the bridge holds automatic launches back from: `since` is the newest refusal's attempt, `text` its T3 error. */
export interface PausedRepo {
  repo: string
  since: string
  until: string
  text: string
}

/** The `owner/repo` a subject key names, in the case the key spells it. */
const repoOfSubject = (subject: SubjectKey): string | null => /^[a-z]+:([^#]+)#/.exec(subject)?.[1] ?? null

/** Each repo with a launch T3 refused for a disabled provider instance in the last {@link CONFIG_FAULT_PAUSE_MS}, in the order of its newest refusal. */
export function pausedRepos(launches: readonly LaunchRecord[], nowMs: number): PausedRepo[] {
  const newest = new Map<string, { at: number; launch: LaunchRecord; repo: string }>()
  for (const l of launches) {
    // docketship#2787: a launch that did not fail is skipped before its subject or time is read; the hub's launch runner reads every launch on every pass.
    if (l.errorCode === null) continue
    const at = Date.parse(l.attemptedAt)
    if (nowMs - at >= CONFIG_FAULT_PAUSE_MS || configBlockOf(l.errorText) === null) continue
    const repo = repoOfSubject(l.subjectKey)
    if (repo === null) continue
    const seen = newest.get(repo.toLowerCase())
    if (seen === undefined || at > seen.at) newest.set(repo.toLowerCase(), { at, launch: l, repo })
  }
  return [...newest.values()]
    .sort((a, b) => b.at - a.at)
    .map(({ at, launch, repo }) => ({ repo, since: launch.attemptedAt, until: new Date(at + CONFIG_FAULT_PAUSE_MS).toISOString(), text: launch.errorText ?? '' }))
}
