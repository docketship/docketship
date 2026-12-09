// The hub's retry of a Fix that settled with no push. A red PR whose Fix thread ended `claims-done` ("Fix settled with no push") gets one more automatic attempt before the row waits on the owner.
// A checks-only head has its failed CI jobs rerun once per head sha. A head that conflicts with its base gets one more Fix once the base branch's head has moved from the one the Fix launched on.
// The bridge's tick never reads these records; the hub's launch class runs this (`packages/hub/src/automation-launch-rules.ts`). Specs: reqts/auto-fix.md.
import type { AutomationRecord, EnvSnapshot, PrSnapshot, Row, SubjectKey, ThreadFacts } from '../core/model.js'
import { fixEscalation, fixSettledNoPush, type FixRecordsOf } from './fix-ending.js'
import { baseShaOf } from '../core/stuck-automation.js'

/** What the retry does for a row: rerun the head's failed CI jobs, launch one more Fix on the base head `baseSha`, or (docketship#3835) launch the one escalated Fix on a larger model once the retry also left the head red. */
export type FixRetryKind = { kind: 'rerun' } | { kind: 'fix'; baseSha: string } | { kind: 'escalate' }

type RedWhy = Extract<Row['state']['facts'], { kind: 'red' }>['why']

const has = (automation: readonly AutomationRecord[], rule: string, key: SubjectKey, headSha: string): boolean => automation.some((r) => r.rule === rule && r.threadId === key && r.key === headSha)

/** The base head of the newest `fix-noop-base` record on a head sha (docketship#4542: the one its newest Fix launched on; else the one first seen after the Fix settled), or null with no record. */
const observedBase = (automation: readonly AutomationRecord[], key: SubjectKey, headSha: string): string | null =>
  automation.reduce<AutomationRecord | null>((newest, r) => (r.rule === 'fix-noop-base' && r.threadId === key && r.key === headSha && (newest === null || r.at >= newest.at) ? r : newest), null)?.value ?? null

/**
 * What the retry does for a red PR row whose Fix on `headSha` already ran, or null for none. `settledNoPush` says that Fix ended `claims-done`.
 * Checks only (no conflict, no stale status): one rerun per head sha. A conflict, with or without red checks: one more Fix per head sha, once the base head differs from the one first seen.
 * `escalationDue` goes first: the retry is spent by then, and the next step is one Fix on a larger model.
 * A conflict with no recorded base sight, or no base head in the snapshot, reads null: {@link pickBaseSights} records the sight first.
 */
export function fixRetryOf(input: { key: SubjectKey; headSha: string; why: RedWhy; baseSha: string | null; settledNoPush: boolean; automation: readonly AutomationRecord[]; /** docketship#3835: the first Fix and its retry both ended with no push and no escalated Fix was sent (`fixEscalation(...).due`). */ escalationDue?: boolean }): FixRetryKind | null {
  const { key, headSha, why, baseSha, automation } = input
  if (!input.settledNoPush) return null
  if (input.escalationDue === true) return { kind: 'escalate' }
  if (why.includes('conflict')) {
    if (baseSha === null || has(automation, 'fix-base-retry', key, headSha)) return null
    const seen = observedBase(automation, key, headSha)
    return seen === null || seen === baseSha ? null : { kind: 'fix', baseSha }
  }
  if (why.includes('checks') && !why.includes('stale-status')) return has(automation, 'fix-rerun', key, headSha) ? null : { kind: 'rerun' }
  return null
}

/**
 * The retry read of one snapshot: {@link fixRetryOf} over the Fix endings of `threads`, the Fix records of `automation` (the whole ledger, or one row's records) and the base heads of `envs`.
 * The hub's retry pass (`packages/hub/src/automation-launch-rules.ts`) acts on it, and the hub's row notes (docketship#4551) read the same answer, so a note names a retry the pass would make.
 */
export function fixRetryReader(threads: readonly ThreadFacts[], automation: readonly AutomationRecord[] | FixRecordsOf, envs: readonly EnvSnapshot[]): (key: SubjectKey, pr: Pick<PrSnapshot, 'repo' | 'baseRef' | 'headSha'>, why: RedWhy) => FixRetryKind | null {
  const noPush = fixSettledNoPush(threads, automation)
  const escalation = fixEscalation(threads, automation)
  return (key, pr, why) =>
    pr.headSha === null
      ? null
      : fixRetryOf({ key, headSha: pr.headSha, why, baseSha: baseShaOf(pr, envs), settledNoPush: noPush(key, pr.headSha), automation: typeof automation === 'function' ? automation(key) : automation, escalationDue: escalation.due(key, pr.headSha) })
}

/** A conflicting head whose Fix settled with no push and whose launch recorded no base head, with the base head the hub sees now. The rule writes it as a `fix-noop-base` record, so a later pass can tell whether the base moved. */
export interface BaseSight {
  key: SubjectKey
  headSha: string
  baseSha: string
}

/** The conflicting red PR rows whose Fix settled with no push and that have no `fix-noop-base` record for their head sha yet, with the base head the snapshot holds. */
export function pickBaseSights(input: {
  rows: readonly Row[]
  prs: readonly PrSnapshot[]
  envs: readonly EnvSnapshot[]
  settledNoPush: (key: SubjectKey, headSha: string) => boolean
  automation: readonly AutomationRecord[]
  /** docketship#3053: the Fix records of one PR row, from a maintained index. Absent: `automation` is searched for each row. */
  recordsOf?: (key: SubjectKey) => readonly AutomationRecord[]
}): BaseSight[] {
  const prOf = new Map(input.prs.map((pr) => [pr.key, pr]))
  const sights: BaseSight[] = []
  for (const row of input.rows) {
    if (row.kind !== 'pr' || row.state.kind !== 'idle' || row.state.facts.kind !== 'red' || !row.state.facts.why.includes('conflict')) continue
    const pr = prOf.get(row.key)
    if (pr === undefined || pr.headSha === null) continue
    const baseSha = baseShaOf(pr, input.envs)
    const mine = input.recordsOf?.(row.key) ?? input.automation
    if (baseSha === null || observedBase(mine, row.key, pr.headSha) !== null || !has(mine, 'fix', row.key, pr.headSha) || !input.settledNoPush(row.key, pr.headSha)) continue
    sights.push({ key: row.key, headSha: pr.headSha, baseSha })
  }
  return sights
}
