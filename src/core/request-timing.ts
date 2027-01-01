/**
 * docketship#1896: the `request:` log line, one per `/api/*` response, and the read of it that `docketship request-times` makes.
 * The bridge writes `request: at=<epoch ms> path=<path> status=<code> ms=<n>`; `ms` runs from the handler start to the last byte of the body.
 */

/** The API calls the Settings page makes for its General section (`ViewerCard` is its first card) plus the project list. */
const SETTINGS_FIRST_CARD_PATHS: readonly string[] = ['/api/me/viewer', '/api/repos/projects', '/api/me/prefs', '/api/theme-setup', '/api/tailnet-access']

interface RequestRecord {
  at: number
  path: string
  status: number
  ms: number
}

const REQUEST_LINE = /^request: at=(\d+) path=(\S+) status=(\d+) ms=(\d+)$/

/** The record a `request:` line holds, or `null` for any other line. A query string is dropped from the path. */
function parseRequestLine(line: string): RequestRecord | null {
  const match = REQUEST_LINE.exec(line)
  if (match === null) return null
  return { at: Number(match[1]), path: match[2]!.split('?')[0]!, status: Number(match[3]), ms: Number(match[4]) }
}

interface LongestSettingsTime {
  ms: number
  path: string
  calls: number
}

/** The slowest Settings first-card call among the log's lines with `at` in `(now - windowMs, now]`, or `null` when the window holds none. */
export function longestSettingsTime(lines: readonly string[], now: number, windowMs: number): LongestSettingsTime | null {
  let longest: LongestSettingsTime | null = null
  let calls = 0
  for (const line of lines) {
    const record = parseRequestLine(line)
    if (record === null || !SETTINGS_FIRST_CARD_PATHS.includes(record.path)) continue
    if (record.at > now || record.at <= now - windowMs) continue
    calls += 1
    if (longest === null || record.ms > longest.ms) longest = { ms: record.ms, path: record.path, calls: 0 }
  }
  return longest === null ? null : { ...longest, calls }
}
