
// docketship#4092 (reqts/policy-guards.md; mockup reqts/mockups/policy-guards-2026-11-24.html, "Recurring"): a repo's page lists the repo file's `recurring:` entries, as `GET /api/recurring` answers them.

type Last = { kind: 'filed' | 'skipped-open-duplicate' | 'skipped'; dueAt: string; issue?: number | undefined; error?: string | undefined }

/** The body of `GET /api/recurring?repo=`. */
export interface RecurringView {
  repo: string
  entries: Array<{ id: string; cron: string; title: string; nextDue: string | null; last: Last | null }>
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

/** `Mon 2026-11-30 09:00`, in UTC, the zone a `cron` of an entry is read in. */
export function dueText(iso: string | null): string {
  if (iso === null) return 'never'
  return `${WEEKDAYS[new Date(iso).getUTCDay()]} ${iso.slice(0, 10)} ${iso.slice(11, 16)}`
}


