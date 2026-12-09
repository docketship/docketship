// docketship#4076 (reqts/mockups/lessons-2026-11-24.html section 2): the expanded story row's list of the lessons its brief carried, with their counters, and what the brief's thread fetched.

const two = (n: number): string => String(n).padStart(2, '0')
const dayOf = (at: Date): string => `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`

/** `at 14:02` in the reader's time zone; a fetch of an earlier day names the day too. */
export function whenOf(iso: string, nowIso: string): string {
  const at = new Date(iso)
  const time = `at ${two(at.getHours())}:${two(at.getMinutes())}`
  return dayOf(at) === dayOf(new Date(nowIso)) ? time : `on ${dayOf(at)} ${time}`
}

