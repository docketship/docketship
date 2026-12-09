/**
 * PICKER-55: the snooze popover's date math. No DOM, no node imports (the page
 * bundles this module for the browser). Every result is an ISO string with the
 * local UTC offset (`2026-10-12T09:00:00-04:00`), never `toISOString()`'s UTC form,
 * so the bridge stores the wake time the owner picked on his own clock.
 */
export type SnoozeChoice = 1 | 2 | 3 | 5

/** The digit keys that pick a choice while a snooze menu is open; 4 opens the date input and picks nothing. */
export const SNOOZE_KEYS: Partial<Record<string, SnoozeChoice>> = { '1': 1, '2': 2, '3': 3, '5': 5 }

const pad = (n: number): string => String(n).padStart(2, '0')

/** 09:00 local on the given calendar day; month is 0-based, and `day` may overflow into later months. */
function nineLocal(year: number, month: number, day: number): string {
  const at = new Date(year, month, day, 9, 0, 0)
  const offsetMinutes = -at.getTimezoneOffset()
  const sign = offsetMinutes < 0 ? '-' : '+'
  const abs = Math.abs(offsetMinutes)
  const date = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
  return `${date}T09:00:00${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/** 1 Tomorrow, 2 Next Monday (strictly after today), 3 In 2 weeks, each at 09:00 local; 5 Until it changes is `null`. */
export function snoozeUntil(choice: SnoozeChoice, now: Date): string | null {
  const y = now.getFullYear()
  const m = now.getMonth()
  const d = now.getDate()
  switch (choice) {
    case 1:
      return nineLocal(y, m, d + 1)
    case 2:
      return nineLocal(y, m, d + (((1 - now.getDay() + 7) % 7) || 7))
    case 3:
      return nineLocal(y, m, d + 14)
    case 5:
      return null
  }
}

/** A date input's `yyyy-mm-dd` as 09:00 local that day. */
export function snoozeUntilDate(yyyyMmDd: string): string {
  const [y, m, d] = yyyyMmDd.split('-').map(Number)
  return nineLocal(y ?? 1970, (m ?? 1) - 1, d ?? 1)
}

/** Tomorrow's local calendar date as `yyyy-mm-dd`: the date input's `min`. */
export function tomorrowDate(now: Date): string {
  const t = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`
}

/**
 * A date input emits a valid-looking value mid-typing (typing `2` in the year
 * gives `0002-10-07`), so a commit needs a four-digit year of 1000 or more and
 * a day no earlier than `min`.
 */
export function isSnoozableDate(value: string, min: string): boolean {
  const match = /^(\d{4})-\d\d-\d\d$/.exec(value)
  return match !== null && Number(match[1]) >= 1000 && value >= min
}
