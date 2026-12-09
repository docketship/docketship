// reqts/picker-home-redesign.md piece 2 items 1 to 3: pure selectors for the environment panel's machine state and pace chips. No I/O.

/** The days of history a normal needs before a chip judges a change; with fewer, the chip reads `learning`. */
const PACE_MIN_DAYS = 7
/** The trailing days a normal covers. */
const PACE_WINDOW_DAYS = 14
/** A chip is `ok` within this percent of normal, either side. */
const PACE_TOLERANCE_PCT = 10
/** A repo's CI chip shows only when this week's median moved by at least this many minutes. */
const CI_MIN_DELTA_MIN = 1

type PaceState = 'ok' | 'off' | 'learning'
export interface PaceChip {
  state: PaceState
  /** Today's change from the normal in percent, one decimal; null while `learning`. */
  deltaPct: number | null
}
export interface CiChip {
  show: boolean
  /** This week's median minus last week's, in minutes, one decimal. 0 when either week has no runs. */
  deltaMin: number
}
export type MachineState = 'ok' | 'hot'

const oneDecimal = (value: number): number => Math.round(value * 10) / 10

/** The median of `values`; 0 for none. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2
}

/** One pace chip: `daily` is the per-day counts, oldest first, and `today` is the count being judged. The normal is the median of the last 14 entries; under 7 entries or a normal of 0 reads `learning`; outside ±10% reads `off`. */
export function paceChip(daily: readonly number[], today: number): PaceChip {
  const normal = median(daily.slice(-PACE_WINDOW_DAYS))
  if (daily.length < PACE_MIN_DAYS || normal === 0) return { state: 'learning', deltaPct: null }
  const deltaPct = oneDecimal(((today - normal) / normal) * 100)
  return { state: Math.abs(deltaPct) > PACE_TOLERANCE_PCT ? 'off' : 'ok', deltaPct }
}

/** One repo's CI run-time chip: the change from last week's median run time to this week's. It shows when the change is at least 10% and at least 1 minute. */
export function ciChip(lastWeekMs: readonly number[], thisWeekMs: readonly number[]): CiChip {
  if (lastWeekMs.length === 0 || thisWeekMs.length === 0) return { show: false, deltaMin: 0 }
  const last = median(lastWeekMs)
  const deltaMs = median(thisWeekMs) - last
  const deltaMin = oneDecimal(deltaMs / 60_000)
  const show = last > 0 && Math.abs(deltaMs) / last >= PACE_TOLERANCE_PCT / 100 && Math.abs(deltaMs) / 60_000 >= CI_MIN_DELTA_MIN
  return { show, deltaMin }
}

/** `hot` when the machine's load exceeds its `maxLoad`, the test that holds launches (`packages/hub/src/launch-machine.ts` `admission`); a machine with no `maxLoad` is `ok`. */
export function machineState(loadOne: number, maxLoad: number | null): MachineState {
  return maxLoad !== null && loadOne > maxLoad ? 'hot' : 'ok'
}

export interface SlotCount {
  total: number
  busy: number
  /** Open slots shown dashed: kept for the owner's own threads, which automation never fills. */
  reserved: number
}

/** The slot squares per machine: the reserve (one number across machines) is taken from open slots, machine by machine in the order given. A busy slot is never reserved; a reserve larger than the open slots stays partly unplaced. */
export function slotsWithReserve(machines: ReadonlyArray<{ total: number; busy: number }>, reserve: number): SlotCount[] {
  let left = Math.max(0, reserve)
  return machines.map(({ total, busy }) => {
    const reserved = Math.min(left, Math.max(0, total - busy))
    left -= reserved
    return { total, busy, reserved }
  })
}

const DAY_MS = 86_400_000
const utcDay = (ms: number): number => Math.floor(ms / DAY_MS)

/** Events per complete UTC day, oldest first: from the earliest event's day through yesterday, at most the last 15 days (the judged day plus the 14-day normal). Today is left out, since a part-day count reads low against full days. Empty when no event falls before today. */
export function dailySeries(timestamps: readonly string[], now: Date): number[] {
  const yesterday = utcDay(now.getTime()) - 1
  const days = timestamps.map((t) => utcDay(Date.parse(t))).filter((d) => Number.isFinite(d) && d <= yesterday)
  if (days.length === 0) return []
  const first = Math.max(Math.min(...days), yesterday - PACE_WINDOW_DAYS)
  const counts = Array.from({ length: yesterday - first + 1 }, () => 0)
  for (const d of days) if (d >= first) counts[d - first] = (counts[d - first] as number) + 1
  return counts
}

/** The UTC dates (`YYYY-MM-DD`) of the `days` complete days ending yesterday, oldest first: the window `windowSeries` counts over. */
export function windowDays(now: Date, days: number): string[] {
  const yesterday = utcDay(now.getTime()) - 1
  return Array.from({ length: days }, (_, i) => new Date((yesterday - (days - 1 - i)) * DAY_MS).toISOString().slice(0, 10))
}

/** Events per complete UTC day over the `days` days ending yesterday, oldest first; always `days` long, with 0 for a day with none. Today is left out, as in `dailySeries`. */
export function windowSeries(timestamps: readonly string[], now: Date, days: number): number[] {
  const yesterday = utcDay(now.getTime()) - 1
  const first = yesterday - (days - 1)
  const counts = Array.from({ length: days }, () => 0)
  for (const t of timestamps) {
    const d = utcDay(Date.parse(t))
    if (Number.isFinite(d) && d >= first && d <= yesterday) counts[d - first] = (counts[d - first] as number) + 1
  }
  return counts
}

export interface EventPace extends PaceChip {
  /** The count so far on the judged day: today (UTC) up to `now`. */
  today: number
  /** The median of the 14 days before it, each counted up to the same time of day as `now` (0 with no history). */
  normal: number
  /** The judged day, `YYYY-MM-DD` UTC: today. */
  day: string
}

/** A pace chip over event timestamps (docketship#5327): today's count so far against the median of the 14 days before it, each cut at the same time of day, so a part-day count is judged against part-days. */
export function paceFromEvents(timestamps: readonly string[], now: Date): EventPace {
  const today = utcDay(now.getTime())
  const elapsed = now.getTime() - today * DAY_MS
  const times = timestamps.map((t) => Date.parse(t)).filter((ms) => Number.isFinite(ms))
  const earliest = times.reduce((min, ms) => Math.min(min, utcDay(ms)), Infinity)
  const first = Math.max(earliest, today - PACE_WINDOW_DAYS)
  // Per day, the events from its 00:00 UTC through the same time of day as `now`; the days run from the earliest event's day (at most 14 back) through yesterday.
  const counts = Array.from({ length: Math.max(0, today - first) }, () => 0)
  let sofar = 0
  for (const ms of times) {
    const d = utcDay(ms)
    if (d === today) {
      if (ms <= now.getTime()) sofar += 1
    } else if (d >= first && d < today && ms - d * DAY_MS <= elapsed) counts[d - first] = (counts[d - first] as number) + 1
  }
  return { ...paceChip(counts, sofar), today: sofar, normal: median(counts.slice(-PACE_WINDOW_DAYS)), day: new Date(today * DAY_MS).toISOString().slice(0, 10) }
}
