import type { Account, Lane } from './types.js'

// eslint-disable-next-line no-control-regex -- the escape character is the point
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g

/** The line claude-swap prints in place of live usage rows when an account cannot authenticate. */
const SENTINEL = /re-login needed|refresh token|token expired|live credential belongs to another account/i

/**
 * Parses `claude-swap list` stdout. An account starts at a line `  N: name ...`; its `5h:` and `7d:` lines carry their percents.
 * #873: colour codes are stripped first (claude-swap colours its output under FORCE_COLOR, and `\b7d:` has no word boundary after a code's `m`).
 * An account in a sentinel state (token expired, re-login needed) prints `last seen N% used` and no usage rows; that percent stands in for the
 * 7d percent, and a real `7d:` row in the same block wins over it. The sentinel line is kept so a note can say why the account cannot launch.
 * Returns no accounts when no line matches that shape.
 */
export function parseSwapList(stdout: string): Account[] {
  const accounts: Account[] = []
  for (const line of stdout.replace(ANSI, '').split('\n')) {
    const head = /^\s*\d+:\s+(\S.*?)\s*$/.exec(line)
    if (head !== null && !/^\s*[├└│]/.test(line)) {
      accounts.push({ name: head[1] ?? '', sevenDayPercent: null })
      continue
    }
    const last = accounts[accounts.length - 1]
    if (last === undefined) continue
    if (SENTINEL.test(line)) {
      last.sentinel ??= line.trim()
      continue
    }
    const five = /\b5h:\s*(\d+(?:\.\d+)?)%/.exec(line)
    if (five !== null) {
      last.sessionPercent = Number(five[1])
      continue
    }
    const seven = /\b7d:\s*(\d+(?:\.\d+)?)%/.exec(line)
    if (seven !== null) {
      last.sevenDayPercent = Number(seven[1])
      delete last.fromLastSeen
      continue
    }
    const seen = /\blast seen\s+(\d+(?:\.\d+)?)%\s+used\b/.exec(line)
    if (seen !== null && last.sevenDayPercent === null) {
      last.sevenDayPercent = Number(seen[1])
      last.fromLastSeen = true
    }
  }
  return accounts
}

export type LaneChoice = { lane: Lane; percents: number[]; note?: string }

export interface LaneContext {
  /** False when the OpenRouter key cannot afford one launch's `max_tokens`; absent or true: the lane has room. */
  openRouterRoom?: boolean
}

/** A 5-hour bucket at or over this percent has no room for another launch, whatever the 7-day bucket says. */
const SESSION_EXHAUSTED_PERCENT = 100

const sessionExhausted = (account: Account): boolean =>
  account.sessionPercent !== undefined && account.sessionPercent !== null && account.sessionPercent >= SESSION_EXHAUSTED_PERCENT

/** Why an account cannot take another launch now, or undefined when it can. A sentinel account cannot authenticate at all. */
function outReason(account: Account, threshold: number): string | undefined {
  if (account.fromLastSeen === true) return account.sentinel ?? 'claude-swap shows no live usage, only its last-seen percent'
  if (sessionExhausted(account)) return `its 5-hour window is at ${account.sessionPercent}%`
  const cap = account.launchCap ?? threshold
  if (account.sevenDayPercent !== null && account.sevenDayPercent >= cap) return `its 7-day window is at ${account.sevenDayPercent}%`
  return undefined
}

/**
 * Reads only the account marked `(active)`. OpenRouter lane when that account cannot take another launch: its 5-hour window is at 100%,
 * its 7-day usage is at or over `threshold`, or it is in a sentinel state (no live credential). Claude lane when it has room. #835: an
 * unknown usage (no account marked `(active)`, no `7d:` line on the active account, or a list that did not parse) is not an exhausted
 * account, so it keeps the Claude lane and says why in `note`.
 * Other accounts are ignored: a disabled account that still lists 0% must not keep the Claude lane open.
 */
export function laneFrom(accounts: Account[], threshold: number, context: LaneContext = {}): LaneChoice {
  const choice = usageLane(accounts, threshold)
  if (choice.lane !== 'openrouter' || context.openRouterRoom !== false) return choice
  // #817: a key with no credit for one launch fails every thread within seconds; the Claude lane at least starts.
  return { ...choice, lane: 'claude', note: 'the openrouter key cannot afford one launch max_tokens, so the claude lane stays' }
}

function usageLane(accounts: Account[], threshold: number): LaneChoice {
  if (accounts.length === 0) return { lane: 'claude', percents: [], note: 'claude-swap list had no account with a 7d percent' }
  const active = accounts.find((a) => /\(active\)/.test(a.name))
  if (active === undefined) return { lane: 'claude', percents: [], note: 'claude-swap list had no account marked (active)' }
  if (active.sevenDayPercent === null) return { lane: 'claude', percents: [], note: `claude-swap list had no 7d line for the active account ${active.name}` }
  const percents = [active.sevenDayPercent]
  const reason = outReason(active, threshold)
  if (reason !== undefined) {
    const verb = active.fromLastSeen === true ? 'cannot launch' : 'is out'
    return { lane: 'openrouter', percents, note: `the active account ${active.name} ${verb} (${reason}); the openrouter lane` }
  }
  return { lane: 'claude', percents }
}

/** The provider id of the picker's "Any Claude subscription" entry. A launch on it runs on the account with the most 7-day room. */
export const ANY_ACCOUNT = 'any-account'

export type AccountLaneChoice = LaneChoice & { instanceId?: string; notes: string[] }

/** The email at the head of a `claude-swap list` account name (`a@x [Org] (active)`), lower-cased. */
const emailOf = (name: string): string => (/^(\S+)/.exec(name)?.[1] ?? '').toLowerCase()

/**
 * #808: with an account -> instance map, the Claude lane is open while a mapped account can take another launch, and `instanceId` is the
 * instance of the usable account with the most 7-day room. An account with no mapped instance, or no 7d line, is skipped and named in
 * `notes`; so is a mapped account that is out: a sentinel account cannot authenticate, a 5-hour bucket at 100% has no tokens, and a 7-day
 * bucket at or over `threshold` has no overflow room. When every mapped account is out the choice is the OpenRouter lane; `undefined` when
 * no account both maps and has a percent, so the caller falls back to `laneFrom`.
 */
export function laneFromInstances(accounts: Account[], instances: Record<string, string>, threshold: number): AccountLaneChoice | undefined {
  const notes: string[] = []
  const percents: number[] = []
  const usable: { instanceId: string; percent: number }[] = []
  for (const account of accounts) {
    const email = emailOf(account.name)
    const instanceId = instances[email]
    if (instanceId === undefined) notes.push(`claude-swap account ${email} has no T3 instance; skipped`)
    else if (account.sevenDayPercent === null) notes.push(`claude-swap account ${email} has no 7d line; skipped`)
    else {
      percents.push(account.sevenDayPercent)
      const reason = outReason(account, threshold)
      if (reason === undefined) usable.push({ instanceId, percent: account.sevenDayPercent })
      else notes.push(`claude-swap account ${email} is out (${reason}); skipped`)
    }
  }
  const best = usable.reduce<{ instanceId: string; percent: number } | undefined>((a, b) => (a === undefined || b.percent < a.percent ? b : a), undefined)
  if (best === undefined) {
    if (percents.length === 0) return undefined
    return { lane: 'openrouter', percents, notes: [...notes, 'every claude-swap account is out, so the openrouter lane'] }
  }
  return { lane: 'claude', percents, instanceId: best.instanceId, notes }
}
