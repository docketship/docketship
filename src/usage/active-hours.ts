// Active coding schedule (default: Mon–Fri 09:00–18:00 America/New_York) for decaying an account's owner reserve toward reset. Pure; no I/O.

const HOUR_MS = 3_600_000
const WEEK_MS = 7 * 24 * HOUR_MS

/** Local coding hours during which the owner may need reserved capacity. Days use JS weekday numbering: 0 = Sun, 1 = Mon .. 6 = Sat. */
export interface ActiveHoursSchedule {
  timeZone: string
  days: readonly number[]
  startHour: number
  endHour: number
}

/** The owner's default active coding window: Monday through Friday, 09:00–18:00 Eastern time (45 h/week). */
export const DEFAULT_ACTIVE_HOURS: ActiveHoursSchedule = {
  timeZone: 'America/New_York',
  days: [1, 2, 3, 4, 5],
  startHour: 9,
  endHour: 18,
}

const WEEKDAY_INDEX: Readonly<Record<string, number>> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
const FORMATTERS = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let fmt = FORMATTERS.get(timeZone)
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', hourCycle: 'h23' })
    FORMATTERS.set(timeZone, fmt)
  }
  return fmt
}

/** Local `(weekday, hour)` of `ms` in `timeZone`, DST-safe through `Intl.DateTimeFormat`. */
function localWeekdayAndHour(ms: number, timeZone: string): { weekday: number; hour: number } {
  const parts = formatterFor(timeZone).formatToParts(new Date(ms))
  let weekday = 0
  let hour = 0
  for (const part of parts) {
    if (part.type === 'weekday') weekday = WEEKDAY_INDEX[part.value] ?? 0
    else if (part.type === 'hour') hour = Number(part.value) % 24
  }
  return { weekday, hour }
}

/** Active coding hours within `[fromMs, toMs)` under `schedule`. Steps cleanly on UTC hour boundaries so partial hours and DST transitions are exact. */
export function activeHoursBetween(fromMs: number, toMs: number, schedule: ActiveHoursSchedule = DEFAULT_ACTIVE_HOURS): number {
  if (!(toMs > fromMs)) return 0
  const days = new Set(schedule.days)
  let activeMs = 0
  let cursor = fromMs
  while (cursor < toMs) {
    const nextHour = Math.floor(cursor / HOUR_MS + 1) * HOUR_MS
    const stepEnd = Math.min(toMs, nextHour)
    const { weekday, hour } = localWeekdayAndHour(cursor, schedule.timeZone)
    if (days.has(weekday) && hour >= schedule.startHour && hour < schedule.endHour) activeMs += stepEnd - cursor
    cursor = stepEnd
  }
  return activeMs / HOUR_MS
}

/** Share (`0..1`) of a 7-day window's active coding hours still ahead between `nowMs` and `resetMs`; `0` once `resetMs` has passed or no active hours remain. */
export function remainingActiveFraction(nowMs: number, resetMs: number, schedule: ActiveHoursSchedule = DEFAULT_ACTIVE_HOURS): number {
  if (Number.isNaN(resetMs) || resetMs <= nowMs) return 0
  const windowStart = resetMs - WEEK_MS
  const total = activeHoursBetween(windowStart, resetMs, schedule)
  if (total <= 0) return 0
  const left = activeHoursBetween(Math.max(nowMs, windowStart), resetMs, schedule)
  return Math.max(0, Math.min(1, left / total))
}
