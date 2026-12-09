import type { ScorecardDay, ScorecardEvent, ScorecardMetric } from '../../core/scorecard.js'
import { minutes } from '../../core/autonomy-card.js'
import { dayLabel, drilldownView, type DrillEvent } from '../../core/scorecard-drilldown.js'

// docketship v2 Scorecard (reqts/v2-subpages.md S3): the numbers behind /v2/scorecard, from the same day rows and events as /scorecard (`GET /api/scorecard`). The layout is the approved mockup's
// (`reqts/mockups/v2-subpages/scorecard.html`, `scorecard-empty.html`). The cards run worst-versus-normal first; the bars, the dashed normal line and the colors follow the mockup's chart.

const DAY_MS = 86_400_000
/** A chart's drawing box in the mockup: `viewBox="0 -3 374 70"`, the baseline at 64. */
const BASELINE = 64
const BAR_STEP = 26.72
/** A day at 0 still draws a 1.5px solid sliver; a day with no event draws a hollow dashed box this tall instead. */
const MIN_BAR = 1.5
const EMPTY_BOX = 3
/** The events shown before `N MORE ›`. */
export const EVENTS_SHOWN = 4
const SHORT: Record<ScorecardMetric, string> = { 'hands-off-merge': 'MERGE', 'fix-first-try': 'FIX', 'answer-time': 'ANSWER', 'merge-reverted': 'REVERT' }

export interface BarGeom {
  day: string
  x: number
  y: number
  height: number
  today: boolean
  /** No event that day: drawn as a hollow dashed box, apart from a day at 0 (a solid sliver). */
  empty: boolean
  /** The bar's own accessible name, `Dec 2: 50.0 h, 10 answered`. */
  label: string
  /** The hover text: the label and the figure it is measured against. */
  title: string
}

export interface CardModel {
  metric: ScorecardMetric
  name: string
  valueText: string
  valueTone: 'amber' | 'green' | 'plain'
  valueTitle: string
  cap: string
  capTitle: string
  bars: BarGeom[]
  /** The dashed normal line's y, or null with no normal. */
  normalY: number | null
  /** The chart's top, as `100%` or `55.1 h`: the bars and the normal line both fit under it. */
  scale: string
  axis: [string, string]
  normalText: string | null
  normalTitle: string
  /** The worst day's word and figure (`Slowest day`, `Dec 1 (55.1 h)`), and whether it is today's and today is slipping. */
  worst: { word: string; text: string; amber: boolean; title: string } | null
  /** The bar of today draws amber when today is worse than normal. */
  slipping: boolean
}

export interface EventsPanelModel {
  metric: ScorecardMetric
  day: string
  title: string
  /** The metric's one word (`answer`), for the Discuss button's name. */
  short: string
  valueText: string
  cap: string
  capTitle: string
  bars: BarGeom[]
  normalY: number | null
  scale: string
  axis: [string, string]
  normalText: string
  normalTitle: string
  events: DrillEvent[]
}

export interface ScorecardModel {
  repo: string
  /** Today as `Dec 2`. */
  today: string
  cards: CardModel[]
  worse: string[]
  /** The metrics with the 5 events today that score them. */
  scored: number
  better: number
  events: (metric: ScorecardMetric, day: string) => EventsPanelModel
  /** The metric and day the events panel opens on: the first card, today. */
  selected: { metric: ScorecardMetric; day: string }
}

const px = (n: number): number => Math.round(n * 10) / 10

function barsOf(days: ReadonlyArray<{ day: string; share: number | null; label: string; title: string }>, scale: number, todayDay: string): BarGeom[] {
  return days.map((d, i) => {
    const height = d.share === null ? EMPTY_BOX : Math.max(MIN_BAR, d.share * scale)
    return { day: d.day, x: px(2 + i * BAR_STEP), y: px(BASELINE - height), height: px(height), today: d.day === todayDay, empty: d.share === null, label: d.label, title: d.title }
  })
}

/** A chart's top as text: a rate as a percent, a wait in minutes or hours. */
const topText = (metric: ScorecardMetric, ceiling: number): string => (metric === 'answer-time' ? minutes(ceiling) : `${Math.round(ceiling * 1000) / 10}%`)

const lineY = (share: number | null, scale: number): number | null => (share === null ? null : px(BASELINE - Math.min(1, Math.max(0, share)) * scale))

/** The hover text of a metric's big number: today's own figures against the normal. */
function valueTitle(metric: ScorecardMetric, today: { hits: number; total: number }, text: string, normal: string | null): string {
  const counted = metric === 'answer-time' ? `${today.total} answered today, a mean wait of ${text}` : metric === 'merge-reverted' ? `${today.hits} of ${today.total} auto-merges today were reverted` : `${today.hits} of ${today.total} today, ${text}`
  return `${counted}. ${normal === null ? 'No normal yet: under 5 events in the 14 days before today.' : `Normal over the 14 days before today: ${normal}.`}`
}

export function scorecardModel(rows: readonly ScorecardDay[], events: readonly ScorecardEvent[], repo: string, now: Date): ScorecardModel {
  const view = drilldownView(rows, events, repo, now)
  const today = new Date(now.getTime()).toISOString().slice(0, 10)
  const normalFrom = new Date(Date.parse(`${today}T00:00:00Z`) - 14 * DAY_MS).toISOString().slice(0, 10)
  // Worst against normal first. A metric with no comparison (no normal, or no event today) keeps its place after the ones that have one.
  const ranked = view.metrics.map((m, i) => ({ m, i })).sort((a, b) => (b.m.worseBy ?? -1) - (a.m.worseBy ?? -1) || a.i - b.i)
  const cards = ranked.map(({ m }): CardModel => {
    const scale = m.metric === 'answer-time' ? 61 : 62
    const byAnswer = m.metric === 'answer-time'
    const noToday = m.todayText === null
    const valueText = noToday ? '–' : m.metric === 'merge-reverted' ? String(m.today.hits) : (m.todayText ?? '–')
    const ratio = m.worseBy !== null && Number.isFinite(m.worseBy) ? `${m.worseBy.toFixed(1)}× normal` : null
    const floor = m.headline.includes('events needed')
    const cap = noToday
      ? 'NO EVENTS TODAY'
      : `${byAnswer ? `${m.today.total} ANSWERED` : m.metric === 'merge-reverted' ? `OF ${m.today.total} TODAY` : `${m.today.hits} OF ${m.today.total} TODAY`}${byAnswer && ratio !== null ? ` · ${ratio.toUpperCase()}` : ''}${floor ? ' · 5 EVENTS NEEDED' : ''}`
    const normalShare = m.normalLevel === null || m.ceiling === 0 ? null : m.normalLevel / m.ceiling
    const bars = barsOf(m.bars.map((b) => ({ day: b.day, share: b.share, label: b.label, title: `${b.label}${m.normalText === null ? '' : `. Normal over 14 days: ${m.normalText}`}` })), scale, today)
    return {
      metric: m.metric,
      name: m.name,
      valueText,
      valueTone: m.tone === 'warn' ? 'amber' : m.better ? 'green' : 'plain',
      valueTitle: noToday ? 'No event today.' : valueTitle(m.metric, m.today, m.todayText ?? '', m.normalText),
      cap,
      capTitle: m.headline,
      bars,
      normalY: lineY(normalShare, scale),
      scale: topText(m.metric, m.ceiling),
      axis: m.axis,
      normalText: m.normalText,
      normalTitle: m.normalText === null ? 'No normal yet: under 5 events in the 14 days before today.' : `The pooled figure of the 14 days before today: ${m.normalText}.`,
      worst: m.worst === null ? null : { word: m.worst.word, text: `${m.worst.label} (${m.worst.text})`, amber: m.tone === 'warn' && m.worst.day === today, title: `${m.worst.word} of the 14 bars: ${m.worst.label}, ${m.worst.text}.` },
      slipping: m.tone === 'warn',
    }
  })
  const worse = cards.filter((c) => c.slipping).map((c) => c.name)
  const better = view.metrics.filter((m) => m.better).length
  const scored = view.metrics.filter((m) => m.scored).length
  const selected = { metric: cards[0]?.metric ?? 'hands-off-merge', day: today }
  return {
    repo,
    today: dayLabel(today),
    cards,
    worse,
    scored,
    better,
    selected,
    events(metric, day) {
      const m = view.metrics.find((x) => x.metric === metric) ?? view.metrics[0]!
      const before = rows.filter((r) => r.repo.toLowerCase() === repo.toLowerCase() && r.metric === m.metric && r.day >= normalFrom && r.day < today).reduce((sum, r) => sum + r.total, 0)
      const perDay = before / 14
      const maxTotal = Math.max(1, perDay, ...m.bars.map((b) => b.total))
      const listed = view.eventsOf(m.metric, day)
      const barsOfCount = barsOf(m.bars.map((b) => ({ day: b.day, share: b.total === 0 ? null : b.total / maxTotal, label: b.label, title: `${dayLabel(b.day)}: ${b.total} ${b.total === 1 ? m.noun.one : m.noun.many}` })), 62, today)
      const picked = m.bars.find((b) => b.day === day)
      const count = picked?.total ?? 0
      const when = day === today ? 'today' : dayLabel(day)
      return {
        metric: m.metric,
        day,
        title: `EVENTS BEHIND ${day === today ? "TODAY'S" : `${dayLabel(day).toUpperCase()}'S`} ${SHORT[m.metric]} NUMBER`,
        short: SHORT[m.metric].toLowerCase(),
        valueText: String(count),
        cap: `${m.noun.many.toUpperCase()} ${when.toUpperCase()}`,
        capTitle: `${count} ${count === 1 ? m.noun.one : m.noun.many} counted ${day === today ? 'today' : `on ${dayLabel(day)}`}.`,
        bars: barsOfCount,
        normalY: lineY(perDay / maxTotal, 62),
        scale: Number.isInteger(maxTotal) ? String(maxTotal) : maxTotal.toFixed(1),
        axis: m.axis,
        normalText: perDay.toFixed(1),
        normalTitle: `${before} ${m.noun.many} over the 14 days before today, ${perDay.toFixed(1)} a day.`,
        events: listed,
      }
    },
  }
}

export interface PickerLine {
  repo: string
  /** The sparkline of merged PRs a day over 14 days, as SVG polyline points; null for a repo with no merges. */
  points: string | null
  text: string
  warn: boolean
  title: string
}

/** One line per repo, the ones with a worse-than-normal rate first, then the rest by name, repos with no merges last. `repos` adds the repos the hub lists that have no rows. */
export function pickerLines(rows: readonly ScorecardDay[], repos: readonly string[], now: Date): PickerLine[] {
  const today = new Date(now.getTime()).toISOString().slice(0, 10)
  const days = Array.from({ length: 14 }, (_, i) => new Date(Date.parse(`${today}T00:00:00Z`) - (13 - i) * DAY_MS).toISOString().slice(0, 10))
  const names = new Map<string, string>()
  for (const r of [...repos, ...rows.map((row) => row.repo)]) if (!names.has(r.toLowerCase())) names.set(r.toLowerCase(), r)
  const lines = [...names].map(([key, repo]) => {
    const own = rows.filter((r) => r.repo.toLowerCase() === key)
    const merges = days.map((d) => own.filter((r) => r.metric === 'hands-off-merge' && r.day === d).reduce((sum, r) => sum + r.total, 0))
    const peak = Math.max(...merges)
    const metrics = drilldownView(own.map((r) => ({ ...r, repo: key })), [], key, now).metrics
    const slipping = metrics.filter((m) => m.tone === 'warn').sort((a, b) => (b.worseBy ?? 0) - (a.worseBy ?? 0))[0]
    const points = peak === 0 ? null : merges.map((n, i) => `${px((119.6 / 13) * i)},${px(18 - (n / peak) * 16)}`).join(' ')
    let text = 'Nothing worse than normal'
    let title = `${repo}: every rate is within 10% of its 14-day normal.`
    if (slipping !== undefined) {
      text = slipping.higherIsWorse ? `${slipping.name} is ${slipping.worseBy !== null && Number.isFinite(slipping.worseBy) ? `${slipping.worseBy.toFixed(1)}× normal` : 'far above normal'}` : `${slipping.name} is ${slipping.todayText ?? ''}, normal ${slipping.normalText ?? ''}`
      title = `${repo}: ${text}.`
    } else if (peak === 0) {
      text = 'No merges in 14 days'
      title = `${repo}: no PR merged in the last 14 days.`
    } else if (metrics.every((m) => m.normalLevel === null)) {
      text = 'Too few events to score'
      title = `${repo}: under 5 events in the 14 days before today, so no normal yet.`
    }
    const rank = slipping !== undefined ? 0 : peak === 0 ? 3 : metrics.every((m) => m.normalLevel === null) ? 2 : 1
    return { line: { repo, points, text, warn: slipping !== undefined, title } satisfies PickerLine, rank, worse: slipping?.worseBy ?? 0 }
  })
  lines.sort((a, b) => a.rank - b.rank || b.worse - a.worse || a.line.repo.localeCompare(b.line.repo))
  return lines.map((l) => l.line)
}
