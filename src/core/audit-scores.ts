// docketship#407 (reqts/audit-scores.md, "Scores"): the four audit scores whose source is GitHub, as a function of the runs and items GitHub reports. No I/O.
// A score is one `scorecard_day` row per repo, day and metric, in the columns the agent metrics already use (`AuditScoreRow`).
import { dayOf } from './scorecard.ts'

export type AuditMetric = 'ci-median' | 'ci-unrelated-failure' | 'open-items' | 'idle-items' | 'cloud-cost' | 'tool-wait' | 'eval-pass' | 'slop-matches'

/** The audit metrics, in the order a night writes them. */
export const AUDIT_METRICS: readonly AuditMetric[] = ['ci-median', 'ci-unrelated-failure', 'open-items', 'idle-items', 'cloud-cost', 'tool-wait', 'eval-pass', 'slop-matches']

/**
 * One day row of an audit score. A gauge fits the agent metrics' columns by this convention:
 * - `ci-median`: `sumMs` is the median wall time in milliseconds, `total` is 1 (one measurement), so `sumMs / total` over several days is the mean of their medians.
 * - `ci-unrelated-failure`: `hits` PR runs failed on a check the default branch also failed that day, of `total` PR runs that reached a verdict.
 * - `open-items`: `total` is the open issues plus the open PRs.
 * - `idle-items`: `hits` open items had no activity for 30 days, of `total` open items.
 * - docketship#408 (`src/core/audit-sources.ts`): `cloud-cost` holds the month-to-date spend in whole US cents in `total`; `tool-wait` holds the milliseconds waited in `sumMs` over `total` finished tool calls, summed per day;
 *   `eval-pass` holds `hits` passed trials of `total` conclusive trials; `slop-matches` holds the catalog matches plus knip findings in `total`.
 */
export interface AuditScoreRow {
  repo: string
  day: string
  metric: AuditMetric
  hits: number
  total: number
  sumMs: number
}

/** One finished workflow run. `workflow` is the name of the check; `conclusion` is GitHub's (`success`, `failure`, `cancelled`, `skipped`...). */
export interface AuditRun {
  workflow: string
  conclusion: string
  startedAt: string
  endedAt: string
}

/** One open issue or pull request. */
export interface AuditItem {
  number: number
  updatedAt: string
}

interface AuditInput {
  repo: string
  now: Date
  /** The workflow runs of pull requests that started in the last `CI_WINDOW_DAYS` days. */
  prRuns: readonly AuditRun[]
  /** The workflow runs of the default branch over the same window. */
  baseRuns: readonly AuditRun[]
  /** Every open issue and open PR. */
  items: readonly AuditItem[]
}

export const CI_WINDOW_DAYS = 7
const IDLE_DAYS = 30
const DAY_MS = 86_400_000

/** A run that reached a verdict. A cancelled, skipped or neutral run says nothing about the check. */
const decided = (run: AuditRun): boolean => run.conclusion === 'success' || run.conclusion === 'failure'

const wallMs = (run: AuditRun): number => Date.parse(run.endedAt) - Date.parse(run.startedAt)

/** The middle value of `values`; the mean of the two middle ones when the count is even. */
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  const high = sorted[mid] ?? 0
  return sorted.length % 2 === 1 ? high : ((sorted[mid - 1] ?? 0) + high) / 2
}

/**
 * The rows one night writes for `repo`. A repo with no decided PR run in the window gets no `ci-median` and no `ci-unrelated-failure` row, never a zero (`reqts/audit-scores.md`).
 * A PR run is unrelated when it failed and the default branch failed a run of the same workflow on the same UTC day.
 */
export function auditScores(input: AuditInput): AuditScoreRow[] {
  const day = dayOf(input.now.toISOString())
  const since = input.now.getTime() - CI_WINDOW_DAYS * DAY_MS
  const inWindow = (run: AuditRun): boolean => decided(run) && Date.parse(run.startedAt) >= since && wallMs(run) >= 0
  const prRuns = input.prRuns.filter(inWindow)
  const row = (metric: AuditMetric, counts: Partial<Pick<AuditScoreRow, 'hits' | 'total' | 'sumMs'>>): AuditScoreRow => ({ repo: input.repo, day, metric, hits: 0, total: 0, sumMs: 0, ...counts })
  const rows: AuditScoreRow[] = []
  if (prRuns.length > 0) {
    rows.push(row('ci-median', { total: 1, sumMs: Math.round(median(prRuns.map(wallMs))) }))
    const failedOnBase = new Set(input.baseRuns.filter((run) => run.conclusion === 'failure').map((run) => `${run.workflow}\n${dayOf(run.startedAt)}`))
    const unrelated = prRuns.filter((run) => run.conclusion === 'failure' && failedOnBase.has(`${run.workflow}\n${dayOf(run.startedAt)}`))
    rows.push(row('ci-unrelated-failure', { hits: unrelated.length, total: prRuns.length }))
  }
  const idleBefore = input.now.getTime() - IDLE_DAYS * DAY_MS
  rows.push(row('open-items', { total: input.items.length }))
  rows.push(row('idle-items', { hits: input.items.filter((item) => Date.parse(item.updatedAt) < idleBefore).length, total: input.items.length }))
  return rows
}
