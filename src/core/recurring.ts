// docketship#4090 (reqts/policy-guards.md, "Recurring stories"): the five-field cron subset a repo file's `recurring:` entry uses, evaluated in UTC. Pure: no clock, no I/O.
// Fields: minute 0-59, hour 0-23, day of month 1-31, month 1-12, day of week 0-7 (0 and 7 are Sunday). Each field takes `*`, `n`, `a-b`, `*/s`, `a-b/s` and comma lists of those.
// Names (`mon`, `jan`) and macros (`@weekly`) are not read. As in cron, a day that matches either restricted day field runs when both day fields are restricted.

/** One `recurring:` entry of a repo's file (`.github/docketship.yml`). `id` names the label `recurring:<id>`; `body` carries the story's `## Done when`. */
export interface RecurringEntry {
  id: string
  cron: string
  title: string
  labels: string[]
  body: string
}

interface Field {
  name: string
  min: number
  max: number
}

const FIELDS: readonly [Field, Field, Field, Field, Field] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day of week', min: 0, max: 7 },
]

interface Cron {
  minutes: ReadonlySet<number>
  hours: ReadonlySet<number>
  days: ReadonlySet<number>
  months: ReadonlySet<number>
  /** Sunday is 0; a `7` in the source reads as 0. */
  weekdays: ReadonlySet<number>
  /** True when the day-of-month field is `*`; the day-of-week field alone then picks the day. */
  anyDay: boolean
  /** True when the day-of-week field is `*`. */
  anyWeekday: boolean
}

const MINUTE_MS = 60_000
/** A cron that has not matched after this many years never will (the longest gap, 29 February across 2100, is 8 years). */
const SEARCH_YEARS = 9

function numberIn(text: string, field: Field, cron: string): number {
  if (!/^\d+$/.test(text)) throw new Error(`cron ${JSON.stringify(cron)}: ${JSON.stringify(text)} is not a number in the ${field.name} field`)
  const n = Number(text)
  if (n < field.min || n > field.max) throw new Error(`cron ${JSON.stringify(cron)}: ${n} is outside ${field.min}-${field.max} in the ${field.name} field`)
  return n
}

function valuesOf(source: string, field: Field, cron: string): Set<number> {
  const out = new Set<number>()
  for (const part of source.split(',')) {
    const [range = '', step, ...extra] = part.split('/')
    if (extra.length > 0 || part === '') throw new Error(`cron ${JSON.stringify(cron)}: ${JSON.stringify(part)} is not a ${field.name} value`)
    const stride = step === undefined ? 1 : numberIn(step, { ...field, min: 1, max: field.max }, cron)
    let from: number
    let to: number
    if (range === '*') {
      from = field.min
      to = field.max
    } else if (range.includes('-')) {
      const [a = '', b = '', ...more] = range.split('-')
      if (more.length > 0) throw new Error(`cron ${JSON.stringify(cron)}: ${JSON.stringify(range)} is not a range in the ${field.name} field`)
      from = numberIn(a, field, cron)
      to = numberIn(b, field, cron)
      if (from > to) throw new Error(`cron ${JSON.stringify(cron)}: the range ${range} runs backwards in the ${field.name} field`)
    } else {
      from = numberIn(range, field, cron)
      to = step === undefined ? from : field.max
    }
    for (let n = from; n <= to; n += stride) out.add(n)
  }
  return out
}

/** Reads a five-field cron. Throws an error naming the field and value that failed. */
export function parseCron(cron: string): Cron {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5 || parts[0] === '') throw new Error(`cron ${JSON.stringify(cron)} needs 5 fields (minute hour day-of-month month day-of-week), found ${cron.trim() === '' ? 0 : parts.length}`)
  const [minute, hour, day, month, weekday] = FIELDS
  return {
    minutes: valuesOf(parts[0] ?? '', minute, cron),
    hours: valuesOf(parts[1] ?? '', hour, cron),
    days: valuesOf(parts[2] ?? '', day, cron),
    months: valuesOf(parts[3] ?? '', month, cron),
    weekdays: new Set([...valuesOf(parts[4] ?? '', weekday, cron)].map((n) => n % 7)),
    anyDay: parts[2] === '*',
    anyWeekday: parts[4] === '*',
  }
}

function dayMatches(c: Cron, at: Date): boolean {
  const byDate = c.days.has(at.getUTCDate())
  const byWeekday = c.weekdays.has(at.getUTCDay())
  if (c.anyDay && c.anyWeekday) return true
  if (c.anyDay) return byWeekday
  if (c.anyWeekday) return byDate
  return byDate || byWeekday
}

/** The first instant strictly after `after` (seconds and milliseconds of `after` ignored) that `cron` matches, in UTC. Throws when `cron` is invalid or never matches (`0 0 31 2 *`). */
export function nextDue(cron: string, after: Date): Date {
  const c = parseCron(cron)
  let t = Math.floor(after.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS
  const limit = t + SEARCH_YEARS * 366 * 86_400_000
  while (t <= limit) {
    const d = new Date(t)
    const [y, mo, day, h] = [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours()]
    if (!c.months.has(mo + 1)) t = Date.UTC(y, mo + 1, 1)
    else if (!dayMatches(c, d)) t = Date.UTC(y, mo, day + 1)
    else if (!c.hours.has(h)) t = Date.UTC(y, mo, day, h + 1)
    else if (!c.minutes.has(d.getUTCMinutes())) t += MINUTE_MS
    else return d
  }
  throw new Error(`cron ${JSON.stringify(cron)} never matches`)
}

/** The newest instant of `cron` after `after` and at or before `now`, or null when none fell in that window. A caller that was down across several instants files for this one only. */
export function latestDue(cron: string, after: Date, now: Date): Date | null {
  let found = nextDue(cron, after)
  if (found.getTime() > now.getTime()) return null
  for (;;) {
    const following = nextDue(cron, found)
    if (following.getTime() > now.getTime()) return found
    found = following
  }
}
