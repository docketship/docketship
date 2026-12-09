// CONFIG-5 (#199): the per-repo `stall_limit`, `<n>m`: how long a running thread may go quiet before it reads `likely stalled`.

const DEFAULT_STALL_LIMIT = '30m'
export const DEFAULT_STALL_LIMIT_MIN = 30

const STALL_LIMIT_RE = /^(\d+)m$/

/** `stall_limit` in minutes. Absent reads the default; an unparseable value reads the default and warns. */
export function parseStallLimit(value: unknown, warn: (message: string) => void): number {
  if (value === undefined) return DEFAULT_STALL_LIMIT_MIN
  const match = typeof value === 'string' ? STALL_LIMIT_RE.exec(value) : null
  const count = match === null ? 0 : Number(match[1])
  if (match === null || count <= 0) {
    warn(`stall_limit ${JSON.stringify(value)} is not <n>m, using ${DEFAULT_STALL_LIMIT}`)
    return DEFAULT_STALL_LIMIT_MIN
  }
  return count
}
