// docketship#4067: a run that failed because the API or a gateway in front of it did not respond (the 2026-11-21 outage left cards for #2129, #2224 and #2423) re-tries once on its own after the
// outage window. The card shows only when that retry also fails. Pure: it reads rows, PR snapshots and automation records, and writes nothing.
import { isPromotionPr } from './facts.js'
import type { AutomationRecord, PrSnapshot, RepoPolicy, Row, RowState, SubjectKey } from './model.js'

/** How long after the failed run the one retry waits: the outage has had this long to end. */
export const OUTAGE_WINDOW_MS = 30 * 60_000
export const OUTAGE_RETRY_RULE = 'outage-retry'

/** The error texts of a provider or gateway that did not answer: an idle stream, an unknown API error, an overloaded or unavailable upstream. */
const OUTAGE = /sent nothing for \d+ minutes|API or a gateway in front of it|Claude API unknown|overloaded|\b(?:502|503|504|529)\b|bad gateway|service unavailable|gateway time-?out/i

export const isOutageError = (text: string): boolean => OUTAGE.test(text)

/** The `outageAt` instant of a row whose newest run ended on an outage error, or null. */
function outageAtOf(state: RowState): number | null {
  if (state.kind !== 'busy' || state.work.kind !== 'ended' || state.work.ending.kind !== 'errored') return null
  const ending = state.work.ending
  if (ending.error == null || !isOutageError(ending.error) || ending.outageAt === undefined) return null
  const at = Date.parse(ending.outageAt)
  return Number.isFinite(at) ? at : null
}

const threadOf = (state: RowState): string | null => (state.kind === 'busy' && state.work.kind === 'ended' ? state.work.thread.threadId : null)

/** True while the row's card should wait: its run failed in an outage and the one retry for that thread is not spent. */
export function outageHolds(state: RowState, automation: readonly AutomationRecord[]): boolean {
  const thread = threadOf(state)
  return thread !== null && outageAtOf(state) !== null && !automation.some((r) => r.rule === OUTAGE_RETRY_RULE && r.threadId === thread)
}

export interface OutageRetryInput {
  rows: readonly Row[]
  prs: readonly PrSnapshot[]
  automation: readonly AutomationRecord[]
  nowMs: number
  /** The repo's autostart gate: undefined or a null `autostart` leaves the repo out, as for every automatic launch. */
  policyOf: (repo: string) => Pick<RepoPolicy, 'autostart'> | undefined
  queued: (key: SubjectKey) => boolean
  slotBudget?: number | null
}

export interface OutageRetryPick {
  key: SubjectKey
  /** The thread whose run failed; also the `threadId` of the `outage-retry` record. */
  threadId: string
  /** The head sha the retried Fix runs on, which gets its `fix` record. */
  headSha: string
}

/** The red PR rows whose Fix run failed in an outage at least `OUTAGE_WINDOW_MS` ago and whose one retry is not spent, oldest failure first. */
export function pickOutageRetries(input: OutageRetryInput): OutageRetryPick[] {
  const prOf = new Map(input.prs.map((pr) => [pr.key, pr]))
  const spent = new Set(input.automation.filter((r) => r.rule === OUTAGE_RETRY_RULE).map((r) => r.threadId))
  const picks: Array<OutageRetryPick & { at: number }> = []
  for (const row of input.rows) {
    if (row.kind !== 'pr') continue
    const at = outageAtOf(row.state)
    const thread = threadOf(row.state)
    if (at === null || thread === null || spent.has(thread) || input.nowMs - at < OUTAGE_WINDOW_MS || input.queued(row.key)) continue
    if ((input.policyOf(row.repo.toLowerCase())?.autostart ?? null) === null) continue
    const pr = prOf.get(row.key)
    const facts = row.state.facts
    if (facts.kind !== 'red' || facts.stackedOn !== undefined || pr === undefined || pr.headSha === null || isPromotionPr(pr)) continue
    picks.push({ key: row.key, threadId: thread, headSha: pr.headSha, at })
  }
  return picks.sort((a, b) => a.at - b.at).map(({ at: _at, ...pick }) => pick).slice(0, input.slotBudget == null ? undefined : Math.max(0, input.slotBudget))
}
