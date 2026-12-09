// docketship#4098 (reqts/agent-scorecard.md, "Each repo has a drill-down with a 14-day trend"; mockup `reqts/mockups/agent-scorecard-2026-11-24.html`): what the drill-down draws for one repo.
// One card per rate with 14 day bars, its normal and its worst day; the events behind a tapped day list below. The headline, normal and slipping state come from `autonomyView`
// (docketship#4097), so the card and the drill-down never disagree. Pure; no I/O.
import { add, AUTONOMY_METRICS, AUTONOMY_MIN_EVENTS, autonomyView, EMPTY, level, minutes, show, TOLERANCE, type Sum } from './autonomy-card.js'
import type { ScorecardDay, ScorecardEvent, ScorecardMetric } from './scorecard.js'

const DAY_MS = 86_400_000
const BAR_DAYS = 14
/** A revert count's chart tops out at no less than this, so a 1 to 3% revert day is a visible bar. */
const REVERT_SCALE_FLOOR = 0.05
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** `2026-11-24` as `Nov 24`. */
export const dayLabel = (day: string): string => `${MONTHS[Number(day.slice(5, 7)) - 1] ?? ''} ${Number(day.slice(8, 10))}`

/** What an event of the metric is, for the list's heading: `12 Fix launches`. */
const NOUN: Record<ScorecardMetric, { one: string; many: string }> = {
  'hands-off-merge': { one: 'merge', many: 'merges' },
  'fix-first-try': { one: 'Fix launch', many: 'Fix launches' },
  'answer-time': { one: 'answer', many: 'answers' },
  'merge-reverted': { one: 'auto-merge', many: 'auto-merges' },
}
/** The word for a metric's worst day: the lowest for a rate that should be high, the slowest or highest for one that should be low. */
const WORST: Record<ScorecardMetric, string> = { 'hands-off-merge': 'Lowest day', 'fix-first-try': 'Lowest day', 'answer-time': 'Slowest day', 'merge-reverted': 'Highest day' }

interface DrillBar {
  day: string
  hits: number
  total: number
  /** The bar's height as 0 to 1 of the card's tallest, or null for a day with no event. */
  share: number | null
  /** The accessible name: the day, its value and its count. */
  label: string
}

interface DrillMetric {
  metric: ScorecardMetric
  name: string
  /** `58% today · 7 of 12`. */
  headline: string
  /** `warn` while today's rate is outside its normal, else `good`. */
  tone: 'good' | 'warn'
  bars: DrillBar[]
  /** The first and last day of the bars, as `Nov 11` and `Nov 24`. */
  axis: [string, string]
  callout: string
  noun: { one: string; many: string }
  /** docketship v2 Scorecard: the figures the v2 cards draw beside the headline. */
  higherIsWorse: boolean
  /** Today's events, summed. */
  today: Sum
  /** Today's value as text (`55.1 h`, `94%`, `0` for a revert count), or null with no event today. */
  todayText: string | null
  /** The 14-day normal as a number on the metric's own scale (a ratio, or a mean wait in ms), and as text; null under 5 events. */
  normalLevel: number | null
  normalText: string | null
  /** The highest day's value on the same scale as `normalLevel`. */
  tallest: number
  /** The top of the chart's scale: the highest of the bars and the normal line, so the dashed line never clamps off the chart. A revert count never drops under 5%, so a 1 to 3% day shows. */
  ceiling: number
  /** Today has the 5 events the metric needs to be scored (`AUTONOMY_MIN_EVENTS`). Under it, `worseBy` is null and `better` is false. */
  scored: boolean
  /** The metric's worst day among the bars, as its label and its value text; null with no event in the window. */
  worst: { day: string; label: string; text: string; word: string } | null
  /** Today against the normal: above 1 is worse, below 1 better; null with no normal, or under 5 events today. A normal of 0 reads 1 when today is 0 too. */
  worseBy: number | null
  /** Today beats the normal by more than the tolerance. */
  better: boolean
}

export interface DrillEvent {
  number: number
  title: string | null
  detail: string | null
  /** `hit` or `miss`; empty for an answer, which has no hit. */
  verdict: 'hit' | 'miss' | ''
  url: string
}

interface DrilldownView {
  repo: string
  metrics: DrillMetric[]
  /** The metric and day the list opens on: the first slipping metric today, else the first metric. */
  selected: { metric: ScorecardMetric; day: string } | null
  /** The events of one metric on one day: hits first, then misses, each the highest PR number first; a merge and its revert are one PR. */
  eventsOf(metric: ScorecardMetric, day: string): DrillEvent[]
}

/** How much worse today runs than its normal: above 1 is worse. A normal of 0 has no ratio, so it reads 1 when today matches it and infinity when today is on the bad side of it. */
function worseRatio(higherIsWorse: boolean, today: number, normal: number): number {
  if (higherIsWorse) return normal === 0 ? (today === 0 ? 1 : Infinity) : today / normal
  return today === 0 ? (normal === 0 ? 1 : Infinity) : normal / today
}

/** `rows` and `events` are of any repos; only `repo`'s count. `rows` hold today and the days before it. */
export function drilldownView(rows: readonly ScorecardDay[], events: readonly ScorecardEvent[], repo: string, now: Date): DrilldownView {
  // A repo name matches in any case: the hub's rows keep the spelling GitHub gave (`Acme/App`) while the address and the repo filter are lower case.
  const key = repo.toLowerCase()
  const mine = rows.filter((row) => row.repo.toLowerCase() === key).map((row) => ({ ...row, repo: key }))
  const today = new Date(now.getTime()).toISOString().slice(0, 10)
  const days = Array.from({ length: BAR_DAYS }, (_, i) => new Date(Date.parse(`${today}T00:00:00Z`) - (BAR_DAYS - 1 - i) * DAY_MS).toISOString().slice(0, 10))
  // The normal pools the 14 days before today, the window `autonomyView` uses; the bars show the 13 before today and today.
  const normalFrom = new Date(Date.parse(`${today}T00:00:00Z`) - 14 * DAY_MS).toISOString().slice(0, 10)
  const rates = new Map(autonomyView(mine, now).repos.find((r) => r.repo === key)?.rates.map((rate) => [rate.metric, rate]) ?? [])
  const metrics = AUTONOMY_METRICS.flatMap(({ metric, name, higherIsWorse }): DrillMetric[] => {
    const rate = rates.get(metric)
    if (rate === undefined) return []
    const byDay = new Map<string, Sum>()
    for (const row of mine) if (row.metric === metric) byDay.set(row.day, add(byDay.get(row.day) ?? EMPTY, row))
    const todaySum = byDay.get(today) ?? EMPTY
    const levels = days.map((day) => {
      const sum = byDay.get(day)
      return sum === undefined || sum.total === 0 ? null : level(metric, sum)
    })
    const tallest = Math.max(...levels.map((v) => v ?? 0))
    const normalSum = [...byDay].reduce<Sum>((sum, [day, s]) => (day >= normalFrom && day < today ? { hits: sum.hits + s.hits, total: sum.total + s.total, sumMs: sum.sumMs + s.sumMs } : sum), EMPTY)
    const normalLevel = rate.normal === null ? null : level(metric, normalSum)
    // The rates are 0 to 1; the wait and the revert count scale to their own tallest bar or normal, whichever is higher.
    const ceiling = metric === 'answer-time' ? Math.max(tallest, normalLevel ?? 0) : metric === 'merge-reverted' ? Math.max(tallest, normalLevel ?? 0, REVERT_SCALE_FLOOR) : 1
    const bars = days.map((day, i): DrillBar => {
      const sum = byDay.get(day) ?? EMPTY
      const value = levels[i] ?? null
      const text = value === null ? 'no events' : `${show(metric, sum)}, ${metric === 'answer-time' ? `${sum.total} answered` : `${sum.hits} of ${sum.total}`}`
      const share = value === null ? null : ceiling === 0 ? 0 : value / ceiling
      return { day, hits: sum.hits, total: sum.total, share, label: `${dayLabel(day)}: ${text}` }
    })
    // The worst day among the bars that have events: the lowest rate, or for a metric where higher is worse, the highest.
    const counted = bars.filter((_, i) => levels[i] !== null)
    const worst = counted.reduce<DrillBar | null>((a, b) => {
      if (a === null) return b
      const [va, vb] = [levels[bars.indexOf(a)] ?? 0, levels[bars.indexOf(b)] ?? 0]
      return (higherIsWorse ? vb > va : vb < va) ? b : a
    }, null)
    const worstSum = worst === null ? null : (byDay.get(worst.day) ?? EMPTY)
    const normal = rate.normal === null ? 'No normal yet: under 5 events in the 14 days before today.' : `Normal over 14 days: ${rate.normal}.`
    const worstText = worst === null || worstSum === null ? '' : ` ${WORST[metric]}: ${dayLabel(worst.day)} (${metric === 'answer-time' ? minutes(worstSum.sumMs / worstSum.total) : `${worstSum.hits} of ${worstSum.total}`}).`
    // `0 of 31` already holds the revert count; a rate under the 5-event floor reads `5 events needed` rather than a value `today`.
    const count = metric === 'answer-time' ? `${todaySum.total} answered` : `${todaySum.hits} of ${todaySum.total}`
    const headline = todaySum.total === 0 ? 'no events today' : rate.value.endsWith('events needed') ? `${rate.value} · ${count}` : metric === 'merge-reverted' ? `${rate.value} today` : `${rate.value} today · ${count}`
    // Under the 5-event floor today is a count, not a rate: `1 of 1` is no win and `0 of 1` no regression, so neither is compared.
    const scored = todaySum.total >= AUTONOMY_MIN_EVENTS
    const todayLevel = todaySum.total === 0 ? null : level(metric, todaySum)
    const worseBy = !scored || normalLevel === null || todayLevel === null ? null : worseRatio(higherIsWorse, todayLevel, normalLevel)
    return [{
      metric, name, tone: rate.slipping ? 'warn' : 'good',
      headline,
      bars, axis: [dayLabel(days[0] ?? today), dayLabel(today)], callout: `${normal}${worstText}`, noun: NOUN[metric],
      higherIsWorse, tallest, ceiling, scored, today: todaySum, todayText: todaySum.total === 0 ? null : show(metric, todaySum), normalLevel, normalText: rate.normal,
      worst: worst === null || worstSum === null ? null : { day: worst.day, label: dayLabel(worst.day), text: metric === 'answer-time' ? minutes(worstSum.sumMs / worstSum.total) : `${worstSum.hits} of ${worstSum.total}`, word: WORST[metric] },
      worseBy,
      better: worseBy !== null && worseBy < 1 - TOLERANCE,
    }]
  })
  const first = metrics.find((m) => m.tone === 'warn') ?? metrics[0]
  return {
    repo,
    metrics,
    selected: first === undefined ? null : { metric: first.metric, day: today },
    eventsOf(metric, day) {
      const byPr = new Map<number, DrillEvent>()
      for (const event of events) {
        if (event.repo.toLowerCase() !== key || event.metric !== metric || event.day !== day) continue
        const next: DrillEvent = { number: event.number, title: event.title, detail: event.detail, verdict: event.hit === null ? '' : event.hit ? 'hit' : 'miss', url: event.url }
        const held = byPr.get(event.number)
        // A merge and its revert are two events of one PR; the revert is the one that counts.
        if (held === undefined || next.verdict === 'hit') byPr.set(event.number, next)
      }
      const order = { hit: 0, '': 1, miss: 2 }
      return [...byPr.values()].sort((a, b) => order[a.verdict] - order[b.verdict] || b.number - a.number)
    },
  }
}
