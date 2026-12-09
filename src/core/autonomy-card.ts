// docketship#4097 (reqts/agent-scorecard.md, "The picker home shows an Autonomy card"): what the home's Autonomy card prints, from the scorecard's day rows. Pure; no I/O.
// Each repo has one line per rate: today (the UTC day of `now`) against the pooled 14 days before it. A rate with fewer than 5 events in its total reads `5 events needed`
// (the story's Won't line); a normal with fewer than 5 events is left out. A rate worse than its normal by more than 10% (the Pace chips' tolerance, `src/core/pace.ts`) is slipping.
import type { ScorecardDay, ScorecardMetric } from './scorecard.js'

/** The fewest events a rate needs in its total before the card shows it. */
export const AUTONOMY_MIN_EVENTS = 5
/** A rate is on normal within this fraction of it. */
export const TOLERANCE = 0.1
const DAY_MS = 86_400_000

export const AUTONOMY_METRICS: ReadonlyArray<{ metric: ScorecardMetric; name: string; /** True when a higher value is worse. */ higherIsWorse: boolean }> = [
  { metric: 'hands-off-merge', name: 'Merged with no human commit', higherIsWorse: false },
  { metric: 'fix-first-try', name: 'Fix worked on first try', higherIsWorse: false },
  { metric: 'answer-time', name: 'Question to answer', higherIsWorse: true },
  { metric: 'merge-reverted', name: 'Auto-merges reverted', higherIsWorse: true },
]

interface AutonomyRate {
  metric: ScorecardMetric
  name: string
  /** Today's value, or `5 events needed`. */
  value: string
  /** The 14-day normal as text, or null when it has under 5 events. */
  normal: string | null
  slipping: boolean
  /** `▼` when a slipping rate is below its normal, `▲` when above; null when not slipping. */
  arrow: '▼' | '▲' | null
  /** The accessible name: the rate, its value, and its direction and normal in words. */
  label: string
}

interface AutonomyRepo {
  repo: string
  rates: AutonomyRate[]
}

interface AutonomyView {
  repos: AutonomyRepo[]
  /** `N repos slipping`, or `on normal`. */
  summary: string
  tone: 'calm' | 'warn'
}

export interface Sum {
  hits: number
  total: number
  sumMs: number
}

export const add = (sum: Sum, row: ScorecardDay): Sum => ({ hits: sum.hits + row.hits, total: sum.total + row.total, sumMs: sum.sumMs + row.sumMs })

/** The number the comparison reads: a ratio of hits to total, or for answer time the mean wait in milliseconds. */
export const level = (metric: ScorecardMetric, sum: Sum): number => (metric === 'answer-time' ? sum.sumMs / sum.total : sum.hits / sum.total)

export function minutes(ms: number): string {
  const min = ms / 60_000
  return min < 60 ? `${Math.round(min)} min` : `${(min / 60).toFixed(1)} h`
}

/** A value as text: `94%`, `38 min` (`1.2 h` from an hour), or `0 of 31`. */
export function show(metric: ScorecardMetric, sum: Sum): string {
  if (metric === 'answer-time') return minutes(sum.sumMs / sum.total)
  if (metric === 'merge-reverted') return `${sum.hits} of ${sum.total}`
  return `${Math.round((sum.hits / sum.total) * 100)}%`
}

export const EMPTY: Sum = { hits: 0, total: 0, sumMs: 0 }

/** The card's lines for `rows`, which hold the day rows of today and the 14 days before it (older rows are ignored). */
export function autonomyView(rows: readonly ScorecardDay[], now: Date): AutonomyView {
  const today = new Date(now.getTime()).toISOString().slice(0, 10)
  const first = new Date(now.getTime() - 14 * DAY_MS).toISOString().slice(0, 10)
  const byRepo = new Map<string, Map<ScorecardMetric, { today: Sum; normal: Sum; seen: boolean }>>()
  for (const row of rows) {
    if (row.day > today || row.day < first) continue
    const metrics = byRepo.get(row.repo) ?? new Map()
    const cell = metrics.get(row.metric) ?? { today: EMPTY, normal: EMPTY, seen: false }
    metrics.set(row.metric, row.day === today ? { ...cell, today: add(cell.today, row), seen: true } : { ...cell, normal: add(cell.normal, row), seen: true })
    byRepo.set(row.repo, metrics)
  }
  const repos: AutonomyRepo[] = [...byRepo.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([repo, metrics]) => ({
      repo,
      rates: AUTONOMY_METRICS.flatMap(({ metric, name, higherIsWorse }): AutonomyRate[] => {
        const cell = metrics.get(metric)
        if (cell === undefined) return []
        const known = cell.normal.total >= AUTONOMY_MIN_EVENTS
        const normal = known ? show(metric, cell.normal) : null
        if (cell.today.total < AUTONOMY_MIN_EVENTS) {
          return [{ metric, name, value: `${AUTONOMY_MIN_EVENTS} events needed`, normal, slipping: false, arrow: null, label: `${name}: ${AUTONOMY_MIN_EVENTS} events needed${normal === null ? '' : `, normal ${normal}`}` }]
        }
        const value = show(metric, cell.today)
        if (!known) return [{ metric, name, value, normal, slipping: false, arrow: null, label: `${name}: ${value}` }]
        const current = level(metric, cell.today)
        const base = level(metric, cell.normal)
        const above = current > base
        const slipping = higherIsWorse ? current > base * (1 + TOLERANCE) : current < base * (1 - TOLERANCE)
        const label = slipping ? `${name}: ${value}, ${above ? 'up' : 'down'} from a normal of ${normal}` : `${name}: ${value}, normal ${normal}`
        return [{ metric, name, value, normal, slipping, arrow: slipping ? (above ? '▲' : '▼') : null, label }]
      }),
    }))
  const slipping = repos.filter((r) => r.rates.some((rate) => rate.slipping)).length
  return { repos, summary: slipping === 0 ? 'on normal' : `${slipping} ${slipping === 1 ? 'repo' : 'repos'} slipping`, tone: slipping === 0 ? 'calm' : 'warn' }
}
