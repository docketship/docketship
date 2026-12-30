// docketship#409 (reqts/audit-scores.md, "Drift and launch"): when an audit score has drifted, and which limit stops its launch. Pure; no I/O.
// A score drifts when it is worse than its baseline (the median of the 30 days before the three nights under test) by more than its band on each of three consecutive nights.
import type { AuditScoreRow } from './audit-scores.ts'
import { dayOf } from './scorecard.ts'

export type AuditName = 'tests-and-ci' | 'stale-items'

/** The scores whose drift launches an audit thread. The four scores of docketship#408 (cloud-cost, tool-wait, eval-pass, slop-matches) are recorded and shown; their audits have no brief template yet, so they launch nothing. */
export type DriftMetric = 'ci-median' | 'ci-unrelated-failure' | 'open-items' | 'idle-items'
export const DRIFT_METRICS: readonly DriftMetric[] = ['ci-median', 'ci-unrelated-failure', 'open-items', 'idle-items']

/** The audit whose thread a metric's drift launches. */
const AUDIT_OF: Record<DriftMetric, AuditName> = {
  'ci-median': 'tests-and-ci',
  'ci-unrelated-failure': 'tests-and-ci',
  'open-items': 'stale-items',
  'idle-items': 'stale-items',
}

/** A metric's band: how much worse than baseline counts as drift. `percent` of the baseline, but never less than `minAbsolute` in the metric's own unit. */
export interface AuditBand {
  percent: number
  minAbsolute: number
}

/** How a metric reads: its value on a day, its unit, and the band a workspace that sets none gets (20% worse, with a minimum change so a small score cannot drift on noise). */
interface MetricSpec {
  /** The day's value in the metric's unit, or null when the row holds none (a share of zero runs). */
  value(row: AuditScoreRow): number | null
  unit: string
  band: AuditBand
  /** The number as text, in its unit. */
  show(value: number): string
}

const rounded = (value: number): string => String(Math.round(value * 10) / 10)

const AUDIT_METRIC_SPECS: Record<DriftMetric, MetricSpec> = {
  'ci-median': { value: (row) => (row.total === 0 ? null : row.sumMs / row.total / 1000), unit: 's', band: { percent: 20, minAbsolute: 30 }, show: (v) => `${rounded(v)} s` },
  'ci-unrelated-failure': { value: (row) => (row.total === 0 ? null : row.hits / row.total), unit: 'share', band: { percent: 20, minAbsolute: 0.05 }, show: (v) => `${rounded(v * 100)}%` },
  'open-items': { value: (row) => row.total, unit: 'items', band: { percent: 20, minAbsolute: 5 }, show: (v) => `${rounded(v)} items` },
  'idle-items': { value: (row) => row.hits, unit: 'items', band: { percent: 20, minAbsolute: 5 }, show: (v) => `${rounded(v)} items` },
}

/** A baseline needs this many days with a row. */
const BASELINE_MIN_DAYS = 14
const BASELINE_DAYS = 30
/** The nights in a row a score must be outside its band. */
const DRIFT_NIGHTS = 3
const DAY_MS = 86_400_000

const dayBefore = (day: string, back: number): string => dayOf(new Date(Date.parse(`${day}T00:00:00Z`) - back * DAY_MS).toISOString())

/** The middle value of `values`; the mean of the two middle ones when the count is even. */
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  const high = sorted[mid] ?? 0
  return sorted.length % 2 === 1 ? high : ((sorted[mid - 1] ?? 0) + high) / 2
}

/** The numbers behind a trigger: what the metric read on each of the three nights, oldest first, against its baseline. */
export interface AuditDrift {
  metric: DriftMetric
  audit: AuditName
  baseline: number
  /** The baseline plus the band: a night above this is outside it. */
  limit: number
  nights: Array<{ day: string; value: number }>
  band: AuditBand
  /** The days of rows the baseline is the median of. */
  baselineDays: number
}

/** The band in force for `metric`: the workspace's settings over the default, field by field. */
export function bandOf(metric: DriftMetric, configured: Partial<Record<DriftMetric, Partial<AuditBand>>> | undefined): AuditBand {
  const base = AUDIT_METRIC_SPECS[metric].band
  const set = configured?.[metric]
  return { percent: set?.percent ?? base.percent, minAbsolute: set?.minAbsolute ?? base.minAbsolute }
}

/**
 * The drift of `metric` on the night of `today` (a UTC `YYYY-MM-DD`), or null. `rows` are one repo's rows of that metric, of any days.
 * Null when a night of the last three has no value, when fewer than 14 of the 30 baseline days hold a row, or when a night sits inside its band.
 */
export function driftOf(rows: readonly AuditScoreRow[], metric: DriftMetric, today: string, band: AuditBand): AuditDrift | null {
  const spec = AUDIT_METRIC_SPECS[metric]
  const byDay = new Map<string, number>()
  for (const row of rows) {
    if (row.metric !== metric) continue
    const value = spec.value(row)
    if (value !== null) byDay.set(row.day, value)
  }
  const nights = Array.from({ length: DRIFT_NIGHTS }, (_, i) => dayBefore(today, DRIFT_NIGHTS - 1 - i))
  const seen = nights.map((day) => ({ day, value: byDay.get(day) }))
  if (seen.some((night) => night.value === undefined)) return null
  const first = nights[0] ?? today
  const held = Array.from({ length: BASELINE_DAYS }, (_, i) => byDay.get(dayBefore(first, i + 1))).filter((value): value is number => value !== undefined)
  if (held.length < BASELINE_MIN_DAYS) return null
  const baseline = median(held)
  const limit = baseline + Math.max((baseline * band.percent) / 100, band.minAbsolute)
  const values = seen.map((night) => ({ day: night.day, value: night.value ?? 0 }))
  if (!values.every((night) => night.value > limit)) return null
  return { metric, audit: AUDIT_OF[metric], baseline, limit, nights: values, band, baselineDays: held.length }
}

/** One line of trigger numbers, for the brief and the drill-down: `ci-median 420 s against a baseline of 300 s (limit 360 s) on 2026-12-28, 2026-12-29, 2026-12-30: 400 s, 410 s, 420 s`. */
export function describeDrift(drift: AuditDrift): string {
  const spec = AUDIT_METRIC_SPECS[drift.metric]
  return `${drift.metric} ${spec.show(drift.nights[drift.nights.length - 1]?.value ?? 0)} against a baseline of ${spec.show(drift.baseline)} (limit ${spec.show(drift.limit)}) on ${drift.nights.map((n) => n.day).join(', ')}: ${drift.nights.map((n) => spec.show(n.value)).join(', ')}`
}

/** The limits on a launch, in the order they are checked. A failed one skips the launch and leaves the trigger armed for the next night. */
const LAUNCH_LIMITS = ['live-work', 'weekly-cap', 'nightly-cap', 'load'] as const
export type LaunchLimit = (typeof LAUNCH_LIMITS)[number]

/** Launches of the same audit on the same repo are at least this many days apart. */
const WEEKLY_CAP_DAYS = 7
/** Audit launches in one night across the workspace. */
const NIGHTLY_CAP = 2

/** One night's outcome for an audit on a repo, a scorecard drill-down event: a launch (with its thread), or a skipped launch naming the limit that stopped it. One per repo, day and audit. */
export interface AuditEvent {
  repo: string
  day: string
  audit: AuditName
  kind: 'launched' | 'skipped'
  /** The limit that skipped the launch; null for a launch. */
  limit: LaunchLimit | null
  threadId: string | null
  /** The trigger numbers, and for a skip the limit's reason. */
  detail: string
}

export interface LimitFacts {
  /** The audit has a live thread or an open PR on the repo. */
  liveWork: boolean
  /** The day of this audit's last launch on this repo, or null. */
  lastLaunchDay: string | null
  /** The audit launches already recorded for tonight across the workspace. */
  launchesTonight: number
  /** The agent machine's 1-minute load and the limit it must not exceed; null when it has no reading (such a machine is not held). */
  load: { one: number; max: number } | null
}

/** The first limit that stops a launch on `today`, with the sentence that names it; null when none does. */
export function failedLimit(facts: LimitFacts, today: string): { limit: LaunchLimit; reason: string } | null {
  if (facts.liveWork) return { limit: 'live-work', reason: 'the audit has a live thread or an open PR on this repo' }
  if (facts.lastLaunchDay !== null && facts.lastLaunchDay > dayBefore(today, WEEKLY_CAP_DAYS)) return { limit: 'weekly-cap', reason: `the audit launched on this repo on ${facts.lastLaunchDay}, under ${WEEKLY_CAP_DAYS} days ago` }
  if (facts.launchesTonight >= NIGHTLY_CAP) return { limit: 'nightly-cap', reason: `${facts.launchesTonight} audit launches already tonight` }
  if (facts.load !== null && facts.load.one > facts.load.max) return { limit: 'load', reason: `load ${rounded(facts.load.one)} is above ${rounded(facts.load.max)}` }
  return null
}
