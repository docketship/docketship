// docketship#4096 (reqts/agent-scorecard.md, "docketship digest"): the text block `docketship digest` prints. A function of its input alone: no clock, no I/O, no model.
import type { MetricRate, Reading, ScorecardMetric } from './scorecard.ts'

export interface DigestInput {
  repo: string
  /** The UTC day the digest is for, `YYYY-MM-DD`. */
  today: string
  rates: readonly MetricRate[]
  /** Visible rows of the repo, one entry per section, ascending by section. */
  sections: ReadonlyArray<{ section: string; count: number }>
  /** Launches whose attempt began since 00:00 UTC of `today`. */
  launches: number
}

const LABELS: Record<ScorecardMetric, string> = {
  'hands-off-merge': 'hands-off merge',
  'fix-first-try': 'fix first try',
  'answer-time': 'answer time',
  'merge-reverted': 'merge reverted',
}

const percent = (hits: number, total: number): number => Math.round((hits / total) * 100)

/** A mean wait as `45s`, `20m` or `1h 05m`, rounded to the unit shown. */
export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
}

const todayText = (metric: ScorecardMetric, r: Reading): string => {
  if (r.total === 0) return metric === 'answer-time' ? 'no answers' : 'no events'
  if (metric === 'answer-time') return `${duration(r.sumMs / r.total)} over ${r.total} ${r.total === 1 ? 'answer' : 'answers'}`
  return `${r.hits} of ${r.total} (${percent(r.hits, r.total)}%)`
}

const normalText = (metric: ScorecardMetric, r: Reading): string => {
  if (r.total === 0) return metric === 'answer-time' ? 'no answers' : 'no events'
  if (metric === 'answer-time') return todayText(metric, r)
  return `${percent(r.hits, r.total)}% (${r.hits} of ${r.total})`
}

export function formatDigest(input: DigestInput): string {
  const table = input.rates.map((rate) => ({ label: LABELS[rate.metric], today: todayText(rate.metric, rate.today), normal: normalText(rate.metric, rate.normal) }))
  const labelWidth = Math.max(...table.map((t) => t.label.length))
  const todayWidth = Math.max(...table.map((t) => t.today.length))
  const sectionWidth = Math.max(0, ...input.sections.map((s) => s.section.length))
  return (
    [
      `docketship digest: ${input.repo}, ${input.today} (UTC)`,
      '',
      'Autonomy: today, and the 14 days before it',
      ...table.map((t) => `  ${t.label.padEnd(labelWidth)}  ${t.today.padEnd(todayWidth)}  normal ${t.normal}`),
      '',
      'Rows by section',
      ...(input.sections.length === 0 ? ['  none'] : input.sections.map((s) => `  ${s.section.padEnd(sectionWidth)}  ${s.count}`)),
      '',
      `Launches since 00:00 UTC: ${input.launches}`,
      '',
    ].join('\n')
  )
}
