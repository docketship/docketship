// docketship#2955, reqts/picker-home-redesign.md piece 2 item 4: days of work left at the current pace. Pure: no I/O.
import { median } from './pace.ts'
import type { RepoOrder } from './story-order.ts'

/** Closed epics with a Build record a repo needs before its growth factor leaves 1.0. */
const GROWTH_MIN_EPICS = 3
/** The trailing complete days the stories-done-per-day pace averages. */
const PACE_DAYS = 14
const DAY_MS = 86_400_000

const twoDecimals = (value: number): number => Math.round(value * 100) / 100

/** One closed epic: its story count when it entered Build, and its count when it closed. */
export interface GrowthRecord {
  atBuild: number
  final: number
}

/** The median of final ÷ atBuild over closed epics. Under 3 records with stories at Build start, the factor is 1 and `estimate` is true. */
export function growthFactor(closed: readonly GrowthRecord[]): { factor: number; estimate: boolean } {
  const ratios = closed.filter((record) => record.atBuild > 0).map((record) => record.final / record.atBuild)
  if (ratios.length < GROWTH_MIN_EPICS) return { factor: 1, estimate: true }
  return { factor: twoDecimals(median(ratios)), estimate: false }
}

/** Days until `openJamesStories` (each worth `factor` stories once Claude's additions count) are done at `donePerDay`, rounded; null when nothing is done per day. */
export function workLeft(openJamesStories: number, factor: number, donePerDay: number): number | null {
  if (!(donePerDay > 0)) return null
  return Math.round((openJamesStories * factor) / donePerDay)
}

/**
 * Each epic's days left, in priority order: the day that epic finishes, counting the epics ahead of it. `openByEpic` is each epic's open stories by ref; an epic the order
 * does not hold goes after the ordered ones, by number. No days at all when nothing is done per day.
 */
export function epicDaysLeft(order: RepoOrder, openByEpic: ReadonlyMap<string, number>, donePerDay: number, factor = 1): Map<string, number> {
  const days = new Map<string, number>()
  if (!(donePerDay > 0)) return days
  const numberOf = (ref: string): number => Number(ref.slice(ref.lastIndexOf('#') + 1))
  const ordered = order.epics.map((entry) => entry.epic).filter((ref) => openByEpic.has(ref))
  const unordered = [...openByEpic.keys()].filter((ref) => !ordered.includes(ref)).sort((a, b) => numberOf(a) - numberOf(b))
  let stories = 0
  for (const ref of [...ordered, ...unordered]) {
    stories += (openByEpic.get(ref) ?? 0) * factor
    days.set(ref, Math.round(stories / donePerDay))
  }
  return days
}

/** Stories done per day: the mean of the last 14 entries of a per-day series (complete days, oldest first); 0 with no history. */
export function donePerDay(daily: readonly number[]): number {
  const window = daily.slice(-PACE_DAYS)
  return window.length === 0 ? 0 : window.reduce((sum, n) => sum + n, 0) / window.length
}

/**
 * An epic counts as the owner's unless a bot filed it (docketship#3025: the issue author is not a `User`) or its labels show automation filed it (`self-heal`, a
 * `mechanical/<kind>` label, or `thread-filed`: docketship#3103, a thread that runs `gh issue create` under the owner's login files an epic whose author is the owner). An epic whose author was not read counts, as it did before the author was carried.
 */
export function isJamesEpic(epic: { labels: readonly string[]; author?: { login: string | null; isBot: boolean } }): boolean {
  if (epic.author?.isBot === true) return false
  return !epic.labels.some((label) => label === 'self-heal' || label === 'thread-filed' || label.startsWith('mechanical/'))
}

/** The UTC date, `YYYY-MM-DD`, `days` after `now`: when the work runs out, so by when to add an epic. */
export function addEpicBy(now: Date, days: number): string {
  return new Date(now.getTime() + days * DAY_MS).toISOString().slice(0, 10)
}
