import type { EnvChip, EnvCi, EnvView } from '../../../packages/hub/src/env-service.ts'
import type { AttentionRow } from '../../core/attention.js'
import { stopsSomething, type ListedBug } from '../../core/bug-budget.js'
import type { StalledCause, WhyLine } from '../../core/why-live.js'
import { needsMatrixOf } from '../../core/needs-board.js'
import { needsSelect } from '../../core/needs-counts.js'
import { rates, type ScorecardDay } from '../../core/scorecard.js'
import { subscriptionWindow, capacityMargin } from '../../core/runway-view.js'
import type { LaneView } from '../../core/merge-lane-card.js'
import type { RunwayResponse } from '../../usage/runway-response.js'
import type { AutostartState } from '../autostart-api.js'
import type { OrderView } from '../priority-types.js'

// docketship#5078 (reqts/home-hierarchy.md): the /v2 home's numbers as plain data, from the payloads the current home already reads. Pure; no I/O. docketship#5083: the By repo sparklines and the
// Moving chart read `GET /api/env`'s `series` (14 daily counts per repo); nothing on the home is a sample value any more.

/** Pace color: green above the 10% tolerance, red below it, ink inside it (`src/core/pace.ts`). */
type PaceTone = 'green' | 'red' | 'ink'

interface PaceView {
  /** `▲ 3.1×`; `–` when the normal is 0 or unknown. */
  text: string
  /** The arrow (`▲`, `▼`, `=`) and the multiple (`3.1×`) of `text`; empty arrow with `–` when the normal is unknown. */
  arrow: string
  value: string
  tone: PaceTone
  /** Today as a multiple of the normal, drawn up to 4×: 0 to 1 of the bar. */
  bar: number
  /** `25 vs 8`. */
  count: string
}

const BAR_CAP = 4
const TOLERANCE = 0.1

/** The pace color, arrow and bar of a multiple of normal: green above the 10% tolerance, red below it, ink inside it. */
export function multipleView(multiple: number): { tone: PaceTone; arrow: string; value: string; bar: number } {
  const tone: PaceTone = multiple > 1 + TOLERANCE ? 'green' : multiple < 1 - TOLERANCE ? 'red' : 'ink'
  return { tone, arrow: tone === 'green' ? '▲' : tone === 'red' ? '▼' : '=', value: `${multiple >= 10 ? Math.round(multiple) : multiple.toFixed(1)}×`, bar: Math.min(multiple, BAR_CAP) / BAR_CAP }
}

/** One Moving row: today's count against its 14-day normal. A normal of 0 has no multiple, so it reads `–` with an empty bar. */
export function paceView(today: number, normal: number): PaceView {
  const count = `${today} vs ${Number(normal.toFixed(1))}`
  if (!(normal > 0)) return { text: '–', arrow: '', value: '–', tone: 'ink', bar: 0, count }
  const multiple = today / normal
  const tone: PaceTone = multiple > 1 + TOLERANCE ? 'green' : multiple < 1 - TOLERANCE ? 'red' : 'ink'
  const arrow = tone === 'green' ? '▲' : tone === 'red' ? '▼' : '='
  const shown = multiple >= 10 ? String(Math.round(multiple)) : multiple.toFixed(1)
  return { text: `${arrow} ${shown}×`, arrow, value: `${shown}×`, tone, bar: Math.min(multiple, BAR_CAP) / BAR_CAP, count }
}

type QualityState = 'HOLDING' | 'SLIPPING' | 'REVERTS'

interface QualityView {
  state: QualityState
  tone: 'ink' | 'amber' | 'red'
  /** `86% fixed first try (normal 89%) · 0 of 65 reverted`; `0 fixes today (normal 89%)` with no fix today, and `0 of 65 reverted today, 3 in the 14 days before` when only the days before hold a revert. */
  text: string
  /** The parts of `text`: today's first-try share (`–` when no first Fix launch ran today), the normal, auto-merged PRs reverted and auto-merged PRs. */
  fixed: string
  /** First Fix launches that ran today; 0 means `fixed` is `–`, not a rate. */
  fixRunsToday: number
  normal: string
  reverted: number
  merged: number
  /** The normal's reverts and merges (the 14 days before today). */
  revertedNormal: number
  mergedNormal: number
  /** Today's first-try share as a multiple of its normal and the difference in points; null with no normal or no fixes today. */
  fixMultiple: number | null
  fixPoints: number | null
}

/** The quality line from the day rows: REVERTS when any auto-merged PR was reverted today or in the 14 days before, SLIPPING when today's first-try fix share is more than 10% below normal, else HOLDING (a share above normal holds). Null with no fix or merge rows. */
export function qualityView(days: readonly ScorecardDay[], today: string): QualityView | null {
  const byMetric = new Map(rates(days, today).map((r) => [r.metric, r]))
  const fix = byMetric.get('fix-first-try')
  const merged = byMetric.get('hands-off-merge')
  const reverted = byMetric.get('merge-reverted')
  if (fix === undefined || merged === undefined || reverted === undefined) return null
  const fixToday = fix.today.total === 0 ? null : fix.today.hits / fix.today.total
  const fixNormal = fix.normal.total === 0 ? null : fix.normal.hits / fix.normal.total
  // The line counts today's merges and reverts; the state also reads the 14 days before today, so a revert in that window shows.
  const mergedTotal = merged.today.total
  const revertedTotal = reverted.today.hits
  const revertedAny = reverted.today.hits + reverted.normal.hits
  if (fixToday === null && fixNormal === null && mergedTotal === 0) return null
  const pct = (v: number | null): string => (v === null ? '–' : `${Math.round(v * 100)}%`)
  const slipping = fixToday !== null && fixNormal !== null && fixNormal > 0 && (fixNormal - fixToday) / fixNormal > TOLERANCE
  const state: QualityState = revertedAny > 0 ? 'REVERTS' : slipping ? 'SLIPPING' : 'HOLDING'
  return {
    state,
    tone: state === 'REVERTS' ? 'red' : state === 'SLIPPING' ? 'amber' : 'ink',
    text: `${fixToday === null ? '0 fixes today' : `${pct(fixToday)} fixed first try`} (normal ${pct(fixNormal)}) · ${revertedTotal === 0 && revertedAny > 0 ? `0 of ${mergedTotal} reverted today, ${reverted.normal.hits} in the 14 days before` : `${revertedTotal} of ${mergedTotal} reverted`}`,
    fixed: pct(fixToday),
    fixRunsToday: fix.today.total,
    normal: pct(fixNormal),
    reverted: revertedTotal,
    merged: mergedTotal,
    revertedNormal: reverted.normal.hits,
    mergedNormal: merged.normal.total,
    fixMultiple: fixToday === null || fixNormal === null || fixNormal === 0 ? null : fixToday / fixNormal,
    fixPoints: fixToday === null || fixNormal === null ? null : Math.round(fixToday * 100) - Math.round(fixNormal * 100),
  }
}

/** The age column's weight of a Needs you cell, `< 1 d` to `> 7 d`. */
const AGE_WEIGHT: readonly number[] = [0, 0.15, 0.3, 0.8]
const COUNT_FULL = 30
/** The sums at which the step rises, for steps 1 to 5. */
const HEAT_AT: readonly number[] = [0.15, 0.3, 0.45, 0.7, 1.1]

/** The step (0 to 5) of the heat ramp for a cell: the age weight plus the count scaled to 0..1 (30 items is full). An item over a week old reads hot alone; a big pile reads hot while young. Null for an empty cell. */
export function heatStep(ageColumn: number, count: number): number | null {
  if (count <= 0) return null
  const sum = (AGE_WEIGHT[ageColumn] ?? 0) + Math.min(count / COUNT_FULL, 1)
  return HEAT_AT.filter((t) => sum >= t).length
}

interface NeedsCell {
  n: number
  step: number | null
}
interface NeedsRowView {
  bucket: string
  name: string
  what: string
  cells: NeedsCell[]
  total: number
}
export interface NeedsView {
  waiting: number
  doNow: number
  overWeek: number
  ages: string[]
  rows: NeedsRowView[]
  /** Per age column, rows summed; then the grand total. */
  columnTotals: number[]
  grand: number
  /** The decisions that close an epic, from `closes` on the rows. */
  next: Array<{ key: string; title: string; url: string | null }>
}

/** The Needs you panel from the hub's needs-you rows; null when nothing waits on the owner. */
export function needsView(rows: readonly AttentionRow[], blocks: Readonly<Record<string, number>>, now: number): NeedsView | null {
  const matrix = needsMatrixOf(rows, blocks, now)
  if (matrix === null) return null
  const view: NeedsRowView[] = matrix.rows.map((r) => ({ bucket: r.bucket, name: r.name, what: r.what, total: r.total, cells: r.cells.map((c, i) => ({ n: c.n, step: r.bucket === 'others' ? null : heatStep(i, c.n) })) }))
  const columnTotals = matrix.ages.map((_, i) => view.reduce((sum, r) => sum + (r.cells[i]?.n ?? 0), 0))
  const grand = view.reduce((sum, r) => sum + r.total, 0)
  // docketship#5469: the Needs page reads the same counts; "over a week" leaves the Not yours row out, as its tooltip says.
  const { counts } = needsSelect(rows, blocks, now)
  return {
    waiting: grand,
    doNow: counts.doNow,
    overWeek: counts.overWeek,
    ages: matrix.ages,
    rows: view,
    columnTotals,
    grand,
    next: rows.filter((r) => (r.closes?.length ?? 0) > 0 && r.presentation.need !== 'fix').slice(0, 2).map((r) => ({ key: r.key ?? '', title: r.title ?? '', url: r.url ?? null })),
  }
}

interface FleetView {
  busy: number
  total: number
  reserved: number
  machines: Array<{ name: string; full: string; cpuPct: number | null; hot: boolean; loadOne: number; cores: number }>
  /** `ON`, `PAUSED`, or null while autostart has not been read. */
  autostart: { state: 'ON' | 'PAUSED'; ready: number; startsThisHour: number; perHour: number } | null
  parked: number
  inLane: number | null
  /** Machines the hub knows with no load reading, each with why. */
  down: Array<{ name: string; reason: string }>
}

/** The Fleet panel: one slot square per thread slot, one row per machine, and the three stats. `lanes` is null while the merge lane has not been read. */
export function fleetView(env: Pick<EnvView, 'machines'> & Partial<Pick<EnvView, 'machinesDown'>>, auto: AutostartState | null, lanes: readonly LaneView[] | null): FleetView {
  const slots = env.machines.flatMap((m) => (m.slots === null ? [] : [m.slots]))
  return {
    busy: slots.reduce((s, x) => s + x.busy, 0),
    total: slots.reduce((s, x) => s + x.total, 0),
    reserved: slots.reduce((s, x) => s + x.reserved, 0),
    machines: env.machines.map((m) => ({ name: machineLabel(m.machine), full: m.machine, loadOne: m.loadOne, cores: m.cores, cpuPct: m.cpuBusy === null ? null : Math.round(m.cpuBusy * 100), hot: m.state === 'hot' })),
    autostart: auto === null ? null : { state: auto.paused ? 'PAUSED' : 'ON', ready: auto.ready, startsThisHour: auto.startsThisHour, perHour: auto.perHour },
    parked: slots.reduce((s, x) => s + x.waiting, 0),
    inLane: lanes === null ? null : lanes.reduce((s, l) => s + l.batches.reduce((n, b) => n + b.prs.length, 0), 0),
    down: (env.machinesDown ?? []).map((m) => ({ name: machineLabel(m.machine), reason: m.reason })),
  }
}

interface CapacityPool {
  name: string
  usedPct: number
  weekGonePct: number | null
  /** Launch cap percent for Claude pools; null for display-only pools (such as Antigravity) that have no automation launch cap. */
  capPct: number | null
  /** Past its launch cap: automation stops using it. */
  over: boolean
  /** The 7-day used percent at the reset, at the hub's 7-day burn (`projection.inputs.slope7dPctPerH`), held between the usage now and 100; null when the hub has no burn or no reset for the pool. */
  forecastPct: number | null
  /** The pool runs out before the reset: the forecast reaches 100%, or the pool is at 100% now. */
  forecastOut: boolean
}

const HOUR_MS = 3_600_000

/** The 7-day used percent at the reset: the usage now plus the burn over the hours left, held between the usage now and 100. */
function forecastAtReset(usedPct: number, slopePctPerH: number | null, resetAt: string | null, now: Date): number | null {
  if (usedPct >= 100) return 100
  if (slopePctPerH === null || resetAt === null) return null
  const hoursLeft = (Date.parse(resetAt) - now.getTime()) / HOUR_MS
  if (Number.isNaN(hoursLeft)) return null
  return Math.round(Math.min(100, Math.max(usedPct, usedPct + slopePctPerH * Math.max(0, hoursLeft))))
}
interface CapacityView {
  margin: { text: string; negative: boolean; title: string } | null
  pools: CapacityPool[]
  /** The OpenRouter week's spend; `spendText` keeps the cents, so a spend under a dollar reads `$0.42` and not `$0`. */
  openrouter: { spendUsd: number; spendText: string } | null
}

const DEFAULT_CAP = 70

/** The Capacity panel from `GET /api/runway`: each Claude account's and Antigravity pool's 7-day used share against the week gone (plus launch cap for Claude), the Claude margin before reset, and the OpenRouter spend. */
export function capacityView(runway: RunwayResponse, now: Date, timeZone?: string): CapacityView {
  const caps = new Map(runway.reserve.accounts.map((a) => [a.key, a.launchCap]))
  const pools = runway.accounts.flatMap((a): CapacityPool[] => {
    if (a.kind !== 'claude-subscription' && a.kind !== 'antigravity') return []
    const week = subscriptionWindow(a, '7d', now)
    if (week === null) return []
    const capPct = a.kind === 'claude-subscription' ? (caps.get(a.key) ?? DEFAULT_CAP) : null
    const resetAt = a.windows.find((w) => w.name === '7d')?.resetAt ?? null
    const forecastPct = forecastAtReset(week.usedPct, a.projection?.inputs.slope7dPctPerH ?? null, resetAt, now)
    return [{ name: a.label, usedPct: week.usedPct, weekGonePct: week.tickPct, capPct, over: capPct !== null && week.usedPct >= capPct, forecastPct, forecastOut: forecastPct !== null && forecastPct >= 100 }]
  })
  const m = capacityMargin(runway, now, timeZone)
  const spendUsd = runway.openrouter === null ? null : Math.max(0, Math.round((runway.openrouter.allowanceUsd - runway.openrouter.usdLeft) * 100) / 100)
  const openrouter = spendUsd === null ? null : { spendUsd, spendText: `$${spendUsd.toFixed(2)}` }
  return { margin: m === null ? null : { text: m.text.replace(' d', 'D').replace('−', '-').toUpperCase(), negative: m.days !== null && m.days < 0, title: m.meta }, pools, openrouter }
}

interface FinishingEpic {
  epic: string
  name: string
  percent: number
  /** The epic's GitHub issue: a Finishing row opens it. */
  url: string | null
  /** The last open story waits on the owner (its blocker is a question for the owner); its issue is where the owner answers. */
  needsOwner: { story: string; url: string | null } | null
}

interface ClosingEntry {
  epic: string
  percent: number
  stories: Array<{ story: string; blocker: { kind: string } | null }>
}

/** The epics at 80% or more from each repo's `closing` (`GET /api/order/<repo>`), fewest stories left first. The last story's blocker names whether it waits on the owner. */
export function finishingView(orders: readonly OrderView[]): FinishingEpic[] {
  return orders
    .flatMap((order) => ((order as OrderView & { closing?: ClosingEntry[] }).closing ?? []).map((c) => ({ c, order })))
    .map(({ c, order }) => {
      const last = c.stories.length === 1 ? c.stories[0] : undefined
      // A `question` blocker is a question for the owner (`storyBlockerOf`).
      const needsOwner = last?.blocker?.kind === 'question'
      return { epic: c.epic, name: order.epics[c.epic]?.title.replace(/^EPIC:\s*/i, '') ?? c.epic, percent: c.percent, url: order.epics[c.epic]?.url ?? null, needsOwner: needsOwner && last !== undefined ? { story: last.story, url: order.stories[last.story]?.url ?? null } : null }
    })
}

interface MovingRow {
  id: string
  label: string
  pace: PaceView
  /** Today's count so far and its 14-day normal by the same time of day; null when the hub sent no chip. */
  today: number | null
  normal: number | null
  /** The judged day, `YYYY-MM-DD` UTC: today; null when the hub sent no chip. */
  day: string | null
  /** The hub's chip when it is off normal (a spike or drop the owner can investigate); null otherwise. */
  off: EnvChip | null
}

/** The Moving rows from the three pace chips of `GET /api/env` (merges, stories, epics): today's count so far against the median of the 14 days before it, each counted up to the same time of day. A chip the hub did not send reads `–`. */
export function movingRows(env: Pick<EnvView, 'chips'>): MovingRow[] {
  const labels: Array<[string, string]> = [['merges', 'PRs landed'], ['stories', 'Stories closed'], ['epics', 'Epics closed']]
  return labels.map(([id, label]) => {
    const chip = env.chips.find((c) => c.id === id)
    return { id, label, today: chip?.today ?? null, normal: chip?.normal ?? null, day: chip?.day ?? null, off: chip !== undefined && chip.state === 'off' && chip.deltaPct !== null ? chip : null, pace: chip === undefined ? { text: '–', arrow: '', value: '–', tone: 'ink', bar: 0, count: '–' } : paceView(chip.today, chip.normal) }
  })
}

/** Points of a polyline in its own viewBox. */
export type Points = Array<[number, number]>

const round1 = (n: number): number => Math.round(n * 10) / 10

/** A By repo sparkline in the 120x20 viewBox: x spreads the days evenly, y runs from 17 (no PRs or issues that day) to 2 (the series' busiest day); a series of zeros is a flat line at 17. */
export function sparkPoints(counts: readonly number[]): Points {
  const max = Math.max(0, ...counts)
  const last = Math.max(counts.length - 1, 1)
  return counts.map((c, i): [number, number] => [round1((i * 120) / last), max === 0 ? 17 : round1(17 - (15 * c) / max)])
}

interface RepoSparks {
  prs: Points
  issues: Points
}

/** The By repo sparklines of `repo` (`owner/name`, or null for the All repos row, which sums every repo the series names). Null when the hub sent no days, so the cell reads a dash. */
function sparksOf(series: EnvView['series'], repo: string | null): RepoSparks | null {
  if (series.days.length === 0) return null
  const zero = series.days.map(() => 0)
  const sum = (pick: (r: EnvView['series']['repos'][number]) => number[]): number[] => series.days.map((_, i) => series.repos.reduce((total, r) => total + (pick(r)[i] ?? 0), 0))
  if (repo === null) return { prs: sparkPoints(sum((r) => r.prs)), issues: sparkPoints(sum((r) => r.issues)) }
  const own = series.repos.find((r) => r.repo.toLowerCase() === repo.toLowerCase())
  return { prs: sparkPoints(own?.prs ?? zero), issues: sparkPoints(own?.issues ?? zero) }
}

/** The multiple at the chart's top edge and the y positions in the 400x112 viewBox: the dashed normal line at 83.5, 4× (the bar cap) at 11.7. */
const CHART_NORMAL_Y = 83.5
const CHART_TOP_Y = 11.7

/** The normal a chart line divides by: the median of the days it draws, else their mean when the median is 0 (a sparse series), else null (nothing happened in 14 days, so there is no multiple). */
function chartNormal(counts: readonly number[]): number | null {
  const sorted = [...counts].sort((a, b) => a - b)
  const mid = sorted.length === 0 ? 0 : sorted.length % 2 === 1 ? (sorted[(sorted.length - 1) / 2] as number) : ((sorted[sorted.length / 2 - 1] as number) + (sorted[sorted.length / 2] as number)) / 2
  if (mid > 0) return mid
  const mean = sorted.length === 0 ? 0 : sorted.reduce((s, n) => s + n, 0) / sorted.length
  return mean > 0 ? mean : null
}

/** One Moving chart line: each day's count as a multiple of `chartNormal`, drawn up to the 4× cap. Null when the series has no normal. */
function chartLine(counts: readonly number[]): Points | null {
  const normal = chartNormal(counts)
  if (normal === null) return null
  const last = Math.max(counts.length - 1, 1)
  const perUnit = (CHART_NORMAL_Y - CHART_TOP_Y) / (BAR_CAP - 1)
  return counts.map((c, i): [number, number] => [round1((i * 400) / last), round1(CHART_NORMAL_Y - (Math.min(c / normal, BAR_CAP) - 1) * perUnit)])
}

/** The Moving chart's two lines from the hub's 14-day series summed over its repos: PRs landed (heavy) and stories closed (faint). Null when the hub sent no days; a line is null when its counts have no normal. */
export function movingChartOf(series: EnvView['series']): { prs: Points | null; stories: Points | null } | null {
  if (series.days.length === 0) return null
  const sum = (pick: (r: EnvView['series']['repos'][number]) => number[]): number[] => series.days.map((_, i) => series.repos.reduce((total, r) => total + (pick(r)[i] ?? 0), 0))
  return { prs: chartLine(sum((r) => r.prs)), stories: chartLine(sum((r) => r.issues)) }
}

interface ByRepoRow {
  repo: string
  /** The `owner/name` the row's links use; null on the All repos row. */
  full: string | null
  /** The 14-day PRs landed and issues closed lines (`sparkPoints`); null when the hub sent no days. */
  sparks: RepoSparks | null
  /** STUCK: open work and nothing closed lately (no story per day, or none in the last 3 days). A repo with nothing open has no flag. */
  flag: 'STUCK' | null
  /** Nothing open and nothing closed per day: the row draws faint. */
  quiet: boolean
  open: number
  perDay: number
  daysLeft: number | null
  /** CI time against normal; `faint` is the `no data` text, `green` a faster run. */
  ci: { text: string; tone: 'green' | 'ink' | 'faint'; /** The repo's CI entry when its median run is slower than last week's: the owner can investigate it. */ slow?: EnvCi }
  release: { text: string; title: string } | null
}

/** `develop CI not green` reads `develop CI` in the By repo cell: the check that holds the release. */
const shortBlocker = (blocker: string): string => blocker.replace(/(\s+(is|has))?\s+not\s+(green|passed)$/i, '')

/** A machine name as the Fleet panel shows it: no `.local` suffix. */
export const machineLabel = (name: string): string => name.replace(/\.local$/i, '')

/** Capacity labels, upper case: the word "account" dropped, and a trailing " 1" dropped when no other account shares the kind (`Team account 1`, `Team account 2`, `Ultra account 1` read `TEAM 1`, `TEAM 2`, `ULTRA`). */
export function poolLabels(names: readonly string[]): string[] {
  const bare = names.map((n) => n.replace(/\baccount\b/gi, ' ').replace(/\s+/g, ' ').trim())
  const kind = (n: string): string => n.replace(/\s+\d+$/, '').toLowerCase()
  // A trailing " 1" drops only where "account" was dropped too ("Ultra account 1" -> ULTRA); a plain "Team 1" keeps its number.
  return bare.map((n, i) => (/\baccount\b/i.test(names[i] ?? '') && /\s1$/.test(n) && bare.filter((o) => kind(o) === kind(n)).length === 1 ? n.replace(/\s1$/, '') : n).toUpperCase())
}

/** The owner's first name, uppercased, for a tag such as `NEEDS JANE`. */
export const needsTag = (ownerFullName: string): string => `NEEDS ${(ownerFullName.trim().split(/\s+/)[0] ?? ownerFullName).toUpperCase()}`

/** One By repo row per repo `env.workLeft.repos` names, with the All repos row first. Open, closed per day and days left come from `workLeft`; CI time from `env.ci`; release from `env.releases`. */
export function byRepoView(env: EnvView): ByRepoRow[] {
  const repos = env.workLeft.repos ?? []
  const ciOf = (repo: string): ByRepoRow['ci'] => {
    const ci = env.ci.find((c) => c.repo.toLowerCase() === repo.toLowerCase())
    if (ci === undefined) return { text: 'no data', tone: 'faint' }
    if (!ci.off) return { text: 'on pace', tone: 'ink' }
    return ci.deltaMin < 0 ? { text: `${Number(Math.abs(ci.deltaMin).toFixed(1))} min faster`, tone: 'green' } : { text: `${Number(ci.deltaMin.toFixed(1))} min slower`, tone: 'ink', slow: ci }
  }
  const releaseOf = (repo: string): ByRepoRow['release'] => {
    const hold = env.releases.find((r) => r.repo.toLowerCase() === repo.toLowerCase())
    return hold === undefined ? null : { text: `held · ${shortBlocker(hold.blocker)}`, title: `Release held: ${hold.blocker}.` }
  }
  const rows = repos.map((r): ByRepoRow => ({
    repo: r.repo.split('/').pop() ?? r.repo,
    full: r.repo,
    sparks: sparksOf(env.series, r.repo),
    flag: r.open > 0 && (r.perDay === 0 || r.recentPerDay === 0) ? 'STUCK' : null,
    quiet: r.open === 0 && r.perDay === 0,
    open: r.open,
    perDay: r.perDay,
    daysLeft: r.days,
    ci: ciOf(r.repo),
    release: releaseOf(r.repo),
  }))
  const count = (tone: (r: ByRepoRow) => boolean): number => rows.filter(tone).length
  const summary = [
    [count((r) => r.ci.text === 'on pace'), 'on pace'],
    [count((r) => r.ci.tone === 'green'), 'faster'],
    [count((r) => r.ci.text.endsWith('slower')), 'slower'],
    [count((r) => r.ci.text === 'no data'), 'no data'],
  ].filter(([n]) => n !== 0).map(([n, w]) => `${n} ${w}`).join(' · ')
  const all: ByRepoRow = {
    repo: 'All repos',
    full: null,
    sparks: sparksOf(env.series, null),
    flag: null,
    quiet: false,
    open: rows.reduce((s, r) => s + r.open, 0),
    perDay: Number(rows.reduce((s, r) => s + r.perDay, 0).toFixed(1)),
    daysLeft: env.workLeft.days,
    ci: { text: summary === '' ? 'no data' : summary, tone: 'ink' },
    release: env.releases.length === 0 ? null : { text: `${env.releases.length} held`, title: env.releases.map((r) => `${r.repo}: ${r.blocker}`).join('; ') },
  }
  return [all, ...rows]
}

type KickstartPress =
  | { kind: 'row'; key: string; op: 'rerun-checks' | 'fix' | 'start' }
  | { kind: 'release'; repo: string; check: 'ci' | 'smoke' }
  | { kind: 'discuss' }
  /** The rows read do not offer the op: the button stays and greys, and its tooltip carries `reason` (docketship#5155). */
  | { kind: 'unavailable'; reason: string }

/** A row as the Stalled panel checks it before a press: the key and the ops its buttons offer (`WhyHubRow.presentation.actions`). */
export interface StalledPressRow {
  key: string
  actions: ReadonlyArray<{ op: string; disabled?: string }>
}

export interface StalledRow {
  key: string
  name: string
  /** docketship#5083: the row's cause, which sets its tag and its kickstart button. A held release row carries `held`. */
  cause: StalledCause
  tag: 'CI RED' | 'CONFLICT' | 'WAITING' | 'HELD'
  tone: 'red' | 'amber'
  /** The text after the tag: `PR #4522 · test-app failing`. */
  detail: string
  /** The kickstart button's label. */
  button: string
  /** docketship#5083: what the button does. `row`: the hub's row verb `op` on the PR row `key`; `release`: `POST /api/env:rerun-release` for the repo's `check`; `discuss`: starts a thread. */
  press: KickstartPress
  /** The epic's line, for the press; absent on a held release. */
  line?: WhyLine
  /** docketship#3700: the `owner/repo#N` of the PR the detail's `PR #N` names, which the page links to GitHub and names in the row tooltip. Absent or null when the detail names no PR. */
  prRef?: string | null
}

/** The PR a Stalled detail names: `PR #4522` in the epic's own repo, `PR owner/repo#9` in another (`shortRef` in `src/core/why-live.ts`). */
const PR_TOKEN = /PR (?:[\w.-]+\/[\w.-]+)?#\d+/

/** The GitHub page of an issue ref `owner/repo#N`. */
export const issueUrl = (ref: string): string => `https://github.com/${ref.slice(0, ref.lastIndexOf('#'))}/issues/${ref.slice(ref.lastIndexOf('#') + 1)}`

/** docketship#3700: the GitHub page of a PR ref `owner/repo#N`. */
export const prUrl = (ref: string): string => `https://github.com/${ref.slice(0, ref.lastIndexOf('#'))}/pull/${ref.slice(ref.lastIndexOf('#') + 1)}`

const trimDot = (text: string): string => text.replace(/\.$/, '')

/** The tag, tone and kickstart button of each cause (`WhyLine.cause`, read from the PR's facts by `causeOf`). */
const CAUSES: Record<StalledCause, Pick<StalledRow, 'tag' | 'tone' | 'button'>> = {
  'ci-red': { tag: 'CI RED', tone: 'red', button: 'Retry CI' },
  conflict: { tag: 'CONFLICT', tone: 'red', button: 'Fix conflict' },
  waiting: { tag: 'WAITING', tone: 'amber', button: 'Second look' },
  held: { tag: 'HELD', tone: 'amber', button: 'Second look' },
}

/** The hub's 409 for an op its fresh row does not list, in words the owner can act on. */
const STALE_REFUSAL = 'Checks are already running, or this PR changed.'

/** A refused press as its row should report it: the stale 409 becomes one plain sentence; a role or data refusal keeps the hub's words and offers no Retry. */
export function pressFailure(message: string): { message: string; retryable: boolean; stale: boolean } {
  if (/is not available on this row/i.test(message)) return { message: STALE_REFUSAL, retryable: false, stale: true }
  if (/needs the maintainer role|is a guest|forbidden/i.test(message)) return { message, retryable: false, stale: false }
  if (/no head sha/i.test(message)) return { message, retryable: false, stale: false }
  return { message, retryable: true, stale: false }
}

/** Why `op` cannot be pressed on `key` from the rows read: no such row, no such op, or the op's own disabled text. Null when the press is available. `rows` undefined means the page read none, so availability is unknown. */
function pressRefusal(rows: readonly StalledPressRow[] | undefined, key: string, label: string, op: string): string | null {
  if (rows === undefined) return null
  const row = rows.find((r) => r.key.toLowerCase() === key.toLowerCase())
  if (row === undefined) return `The hub has no row for PR ${key.slice('pr:'.length)}.`
  const action = row.actions.find((a) => a.op === op)
  if (action === undefined) return `${label} is not available on PR ${key.slice('pr:'.length)} right now.`
  return action.disabled ?? null
}

function epicRow(line: WhyLine, rows?: readonly StalledPressRow[]): StalledRow {
  const pr = PR_TOKEN.exec(line.chain ?? line.pr ?? '')?.[0] ?? null
  const join = (...parts: Array<string | null>): string => parts.filter((p): p is string => p !== null).join(' · ')
  const cause = line.cause ?? 'held'
  // Retry CI and Fix conflict act on the PR the line waits on (`pr:<ref>`); a line with no PR row has nothing to press on, so it starts a thread.
  const prKey = line.targets.find((t) => t.startsWith('pr:'))
  const rowPress = (key: string, op: 'rerun-checks' | 'fix', label: string): KickstartPress => {
    const reason = pressRefusal(rows, key, label, op)
    return reason === null ? { kind: 'row', key, op } : { kind: 'unavailable', reason }
  }
  const press: KickstartPress = prKey !== undefined && cause === 'ci-red' ? rowPress(prKey, 'rerun-checks', CAUSES['ci-red'].button) : prKey !== undefined && cause === 'conflict' ? rowPress(prKey, 'fix', CAUSES.conflict.button) : { kind: 'discuss' }
  const prRef = pr === null ? null : (prKey?.slice('pr:'.length) ?? null)
  const base = { key: line.epic.ref, name: line.epic.name, line, cause, press, prRef, ...CAUSES[cause] }
  if (cause === 'waiting') return { ...base, detail: join(pr, (line.chain ?? '').replace(/ → PR .*$/, '')) }
  if (cause === 'ci-red') return { ...base, detail: join(pr, `${/^(.+?) red\b/.exec(line.sentence)?.[1] ?? 'CI'} failing`) }
  if (cause === 'conflict') return { ...base, detail: join(pr, `conflicts with ${/onflicts with ([^.]+)/.exec(line.sentence)?.[1] ?? 'its base'}`) }
  return { ...base, detail: trimDot(line.sentence) }
}

/** How many epics lead before the held releases follow. The spec places no release row, so the first five epics come first and the rest follow the releases. */
const EPICS_BEFORE_RELEASES = 5

/** docketship#5109: the bugs a held release's blocker names, by the blocker text `releaseReady` returns (`src/core/release-ready.ts`): `bug past budget` names bugs past their budget, `a bug stops the project` names bugs in a tier that stops something. Any other blocker names none. */
const bugBlockers: ReadonlyArray<readonly [RegExp, (bug: ListedBug) => boolean]> = [
  [/^bug past budget$/i, (bug) => bug.view.used !== null && bug.view.used >= 1],
  [/^a bug stops the project$/i, (bug) => stopsSomething(bug.tier)],
]

/** docketship#5109: the bug a Fix should start on for a held release: the first of `bugs` (the hub lists them in `compareBugs` order, `bugList`) that the blocker names, or null when the blocker names no bug or none is listed. */
function releaseBugOf(blocker: string, bugs: readonly ListedBug[]): ListedBug | null {
  const match = bugBlockers.find(([pattern]) => pattern.test(blocker.trim()))
  return match === undefined ? null : (bugs.find(match[1]) ?? null)
}

/** The held release's blocker words that name a bug: the repos whose bug list the Stalled panel reads. */
export const namesBug = (blocker: string): boolean => bugBlockers.some(([pattern]) => pattern.test(blocker.trim()))

/** The Stalled rows: each stuck epic line (cause, PR and what fails), with each held release among them. `epics` counts the epic rows, which the panel's key number shows. `bugs` is each repo's listed bugs (`GET /api/bugs`), for a release held by a bug. `rows` is the page's read of the rows, so an epic's button greys when its PR row does not offer the op (docketship#5155); omitted, every epic button keeps its press. */
export function stalledView(lines: readonly WhyLine[], releases: ReadonlyArray<{ repo: string; blocker: string }>, bugs: Readonly<Record<string, readonly ListedBug[]>> = {}, rows?: readonly StalledPressRow[]): { rows: StalledRow[]; epics: number } {
  const epics = lines.filter((l) => l.tone === 'stuck').map((line) => epicRow(line, rows))
  const bugsOf = (repo: string): readonly ListedBug[] => Object.entries(bugs).find(([name]) => name.toLowerCase() === repo.toLowerCase())?.[1] ?? []
  const held = releases.map((r): StalledRow => {
    const bug = releaseBugOf(r.blocker, bugsOf(r.repo))
    const base = { key: `release:${r.repo}`, name: `${r.repo.split('/').pop() ?? r.repo} release`, cause: 'held', tag: 'HELD', tone: 'amber', detail: r.blocker } as const
    // A release held by the smoke test reruns it; one held by develop CI reruns the failed jobs; one held by a bug presses Start on the first bug the blocker names (docketship#5109; a ready story row lists `start`, not `fix`, `src/core/present.ts` `story-ready`, and the Start thread is the bug's fix);
    // any other hold, or a bug hold whose bugs the page has not read, has no action of its own, so it starts a thread.
    if (/smoke/i.test(r.blocker)) return { ...base, button: 'Rerun smoke', press: { kind: 'release', repo: r.repo, check: 'smoke' } }
    if (bug !== null) return { ...base, button: `Fix #${bug.number}`, press: { kind: 'row', key: bug.key, op: 'start' } }
    if (/\bCI\b/.test(r.blocker)) return { ...base, button: 'Retry CI', press: { kind: 'release', repo: r.repo, check: 'ci' } }
    return { ...base, button: 'Second look', press: { kind: 'discuss' } }
  })
  return { rows: [...epics.slice(0, EPICS_BEFORE_RELEASES), ...held, ...epics.slice(EPICS_BEFORE_RELEASES)], epics: epics.length }
}

/** The status line's lead word. MOVING needs a PR-rate reading that shows PRs landing and no machine down; every other case says what is missing or wrong. */
type StatusState = 'MOVING' | 'STALLED' | 'IDLE' | 'DEGRADED' | 'UNKNOWN'

interface StatusView {
  state: StatusState
  parts: string[]
  /** The capacity phrase, drawn amber when the margin is negative. */
  capacity: { text: string; negative: boolean } | null
}

/**
 * The status line from whichever of the environment and the fleet read. STALLED when PRs landed none so far today against a same-time-of-day normal above 0; DEGRADED when a machine is down;
 * UNKNOWN when the environment read has no PR-rate chip (or only the fleet read answered); IDLE when today and the normal are both 0; else MOVING. Then threads busy, PR rate against normal,
 * stalled epics and the capacity phrase. Null before either read answers (reqts/interface-rules.md rule 12: a missing reading never reads as healthy).
 */
export function statusView(env: EnvView | null, fleet: FleetView | null, stalled: { stuck: number; epics: number } | null, runway: RunwayResponse | null, now: Date): StatusView | null {
  if (env === null && fleet === null) return null
  const merges = env?.chips.find((c) => c.id === 'merges')
  const down = fleet?.down.length ?? env?.machinesDown?.length ?? 0
  const state: StatusState = merges !== undefined && merges.today === 0 && merges.normal > 0 ? 'STALLED' : down > 0 ? 'DEGRADED' : merges === undefined ? 'UNKNOWN' : merges.today === 0 && merges.normal === 0 ? 'IDLE' : 'MOVING'
  const parts: string[] = []
  if (fleet !== null) parts.push(`${fleet.busy} of ${fleet.total} threads busy`)
  if (down > 0) parts.push(`${down} ${down === 1 ? 'machine' : 'machines'} down`)
  if (merges?.deltaPct !== null && merges?.deltaPct !== undefined) parts.push(`PRs landing at ${merges.deltaPct >= 0 ? '+' : '−'}${Math.abs(Math.floor(merges.deltaPct))}% of normal`)
  else if (merges === undefined) parts.push(env === null ? 'environment not read' : 'PR rate not read')
  if (stalled !== null) parts.push(`${stalled.stuck} of ${stalled.epics} epics stalled`)
  const margin = runway === null ? null : capacityMargin(runway, now)
  const days = margin?.days
  const phrase = days === null || days === undefined ? null : days < 0 ? { text: `capacity ${Number(Math.abs(days).toFixed(1))} days short of reset`, negative: true } : { text: `capacity ${Number(days.toFixed(1))} days to spare`, negative: false }
  return { state, parts, capacity: phrase }
}
