// FRAME-14 (#1728): reads `cswap list` into per-account usage. The email and org name on each account line are dropped here, so nothing downstream can leak them.

// eslint-disable-next-line no-control-regex -- the escape character is the point
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g
const SENTINEL = /re-login needed|refresh token|token expired|live credential belongs to another account/i
const MIN_MS = 60_000
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: MIN_MS }

/** One per-model usage line under an account, such as `Fable:   0%   resets Nov 7 07:00   in 3d 15h`. */
interface ModelUsage {
  name: string
  usedPct: number
  /** ISO time the model's window resets; null when the line has no `in` duration. */
  resetAt: string | null
}

export interface ParsedAccount {
  index: number
  /** #3313: a stable id for this account on this install (`accountKeyOf`), set when `parseCswapList` is given a `keyOf`. The email is not kept. */
  key?: string | undefined
  /** 5h window used percent. 0 for an account with a 7d line and no 5h line; null with neither, or when the account needs a login. */
  fiveHourUsedPct: number | null
  sevenDayUsedPct: number | null
  /** ISO time the 5h window resets; null with no 5h line. */
  resetAt: string | null
  /** #3313: ISO time the 7d window resets; null with no 7d line or no `in` duration on it. */
  sevenDayResetAt: string | null
  /** #3313: the per-model lines under the account, in the order `cswap list` prints them. */
  models: ModelUsage[]
  needsLogin: boolean
  /** ISO time the account was last seen, for an account that needs a login. */
  lastSeenAt: string | null
}

/** Milliseconds in `3d 15h`, `43m`, `2d`; null when the text holds no such unit. */
function durationMs(text: string): number | null {
  let total = 0
  let found = false
  for (const m of text.matchAll(/(\d+)\s*([dhm])\b/g)) {
    total += Number(m[1]) * (UNIT_MS[m[2] ?? ''] ?? 0)
    found = true
  }
  return found ? total : null
}

/** The ISO time `in 3d 15h` at the end of `rest` points to, or null when `rest` ends with no such duration. */
function resetFrom(rest: string, now: Date): string | null {
  const left = /\bin\s+((?:\d+\s*[dhm]\s*)+)\s*$/.exec(rest)
  const ms = left === null ? null : durationMs(left[1] ?? '')
  return ms === null ? null : new Date(now.getTime() + ms).toISOString()
}

/** `keyOf` turns the email on an account line into the account's `key`; the email itself is dropped here. */
export function parseCswapList(text: string, now: Date, keyOf?: (email: string) => string): ParsedAccount[] {
  const accounts: ParsedAccount[] = []
  let sawFive = false
  for (const line of text.replace(ANSI, '').split('\n')) {
    const head = /^\s*(\d+):\s+\S/.exec(line)
    if (head !== null && !/^\s*[├└│]/.test(line)) {
      const email = /^\s*\d+:\s+(\S+)/.exec(line)?.[1]
      accounts.push({ index: Number(head[1]), ...(keyOf === undefined || email === undefined ? {} : { key: keyOf(email) }), fiveHourUsedPct: null, sevenDayUsedPct: null, resetAt: null, sevenDayResetAt: null, models: [], needsLogin: false, lastSeenAt: null })
      sawFive = false
      continue
    }
    const last = accounts[accounts.length - 1]
    if (last === undefined) continue
    if (SENTINEL.test(line)) {
      last.needsLogin = true
      continue
    }
    const five = /\b5h:\s*(\d+(?:\.\d+)?)%(.*)$/.exec(line)
    if (five !== null) {
      sawFive = true
      last.fiveHourUsedPct = Number(five[1])
      last.resetAt = resetFrom(five[2] ?? '', now)
      continue
    }
    const seven = /\b7d:\s*(\d+(?:\.\d+)?)%(.*)$/.exec(line)
    if (seven !== null) {
      last.sevenDayUsedPct = Number(seven[1])
      last.sevenDayResetAt = resetFrom(seven[2] ?? '', now)
      if (!sawFive) last.fiveHourUsedPct = 0
      continue
    }
    const model = /^\s*[├└]\s*([^:\s][^:]*?):\s*(\d+(?:\.\d+)?)%(.*)$/.exec(line)
    if (model !== null) {
      last.models.push({ name: model[1] ?? '', usedPct: Number(model[2]), resetAt: resetFrom(model[3] ?? '', now) })
      continue
    }
    const seen = /\blast seen\b.*?·\s*((?:\d+\s*[dhm]\s*)+)\s*ago/.exec(line)
    if (seen !== null) {
      const ms = durationMs(seen[1] ?? '')
      if (ms !== null) last.lastSeenAt = new Date(now.getTime() - ms).toISOString()
    }
  }
  return accounts
}
