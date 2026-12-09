// docketship#3319: the text and numbers of the picker home's Runway card, drawn from the body of `GET /api/runway` (#3318). Pure: the clock and the zone come in as arguments.
import type { RunwayResponse } from '../usage/runway-response.js'

type Exhaustion = RunwayResponse['pool']['launches']

const HOUR_MS = 3_600_000
/** The pool's head band turns red under this many hours. */
const HOT_UNDER_HOURS = 2

/** `Thu 14:20`: the weekday and the 24-hour time of `iso` in `timeZone` (default: the viewer's). */
function weekdayTime(iso: string, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat('en-US', { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(timeZone === undefined ? {} : { timeZone }) }).formatToParts(new Date(iso))
  const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? ''
  return `${part('weekday')} ${part('hour')}:${part('minute')}`
}

/** The pool half of the head: when the pool runs out at the launch cap at the current pace. */
function poolHeadline(launches: Exhaustion, timeZone?: string): string {
  switch (launches.kind) {
    case 'in': return `launches stop ${weekdayTime(launches.at, timeZone)}`
    case 'steady': return 'launches steady'
    case 'out': return 'launches stopped'
    case 'lasts past reset': return 'launches last past the reset'
    case 'unknown': return 'no pace yet'
  }
}

type Account = RunwayResponse['accounts'][number]

const WEEK_MS = 7 * 24 * HOUR_MS
const FIVE_HOUR_MS = 5 * HOUR_MS
const round1 = (n: number): number => Math.round(n * 10) / 10

/** The time gone in a window that ends at `resetAt` and lasts `lengthMs`, as a percent of the window to one decimal, clamped to 0..100; null when the source printed no reset. */
function timeGonePct(resetAt: string | null, lengthMs: number, now: Date): number | null {
  if (resetAt === null) return null
  const ms = Date.parse(resetAt)
  if (Number.isNaN(ms)) return null
  return round1(Math.max(0, Math.min(100, ((now.getTime() - (ms - lengthMs)) / lengthMs) * 100)))
}

export type RunwayWindowName = '7d' | '5h'

/** A subscription account's week or 5 h window with its tick, or null when the account has no such reading. */
export function subscriptionWindow(account: Account, name: RunwayWindowName, now: Date): { usedPct: number; tickPct: number | null; ahead: boolean } | null {
  const w = account.windows.find((x) => x.name === name)
  if (w === undefined) return null
  const tickPct = timeGonePct(w.resetAt, name === '7d' ? WEEK_MS : FIVE_HOUR_MS, now)
  return { usedPct: w.usedPct, tickPct, ahead: tickPct !== null && w.usedPct > tickPct }
}

/** An API account's allowance window with its tick: the period is a week. */
export function allowanceWindow(account: Account, now: Date): { usedPct: number; tickPct: number | null } | null {
  const w = account.windows.find((x) => x.name === 'week-allowance')
  return w === undefined ? null : { usedPct: w.usedPct, tickPct: timeGonePct(w.resetAt, WEEK_MS, now) }
}

/** `$50` for whole dollars, `$12.50` otherwise; `–` when the dollars are unknown. */
export function dollarsLeft(usd: number | null): string {
  if (usd === null) return '–'
  return Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(2)}`
}

/** One login dot of an account row. */
interface LoginDot {
  machine: string
  signedIn: boolean
}

/**
 * The machines that run an instance of `account`, by machine id. A machine that reads the account is signed in. A signed-out instance has no identity, so it joins an account by
 * its `instanceId`: the account whose signed-in sources include that instance id on another machine owns the amber dot. A machine that also reads the account stays green.
 */
export function loginDots(account: Account, problems: RunwayResponse['signInProblems']): LoginDot[] {
  const instances = new Set(account.sources.map((s) => s.instanceId))
  const dots = new Map<string, boolean>(account.sources.map((s) => [s.machineId, true]))
  for (const p of problems) if (instances.has(p.instanceId) && !dots.has(p.machineId)) dots.set(p.machineId, false)
  return [...dots.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([machine, signedIn]) => ({ machine, signedIn }))
}

/**
 * The card's name for each account, by key. A generated label (`Team account 2`, `OpenRouter account 1`) shortens to its plan,
 * keeping the number only when the plan has more than one account (`Team 1`, `Team 2`, `Ultra`), so names fit the D2 name column.
 * An alias the owner set stays as written.
 */
export function displayNames(accounts: ReadonlyArray<Pick<Account, 'key' | 'label'>>): Map<string, string> {
  const GENERATED = /^(.*) account (\d+)$/
  const plans = new Map<string, number>()
  for (const a of accounts) {
    const m = GENERATED.exec(a.label)
    if (m !== null) plans.set(m[1] as string, (plans.get(m[1] as string) ?? 0) + 1)
  }
  return new Map(accounts.map((a) => {
    const m = GENERATED.exec(a.label)
    if (m === null) return [a.key, a.label]
    return [a.key, (plans.get(m[1] as string) ?? 0) > 1 ? `${m[1]} ${m[2]}` : (m[1] as string)]
  }))
}

/** The head of the card: each subscription window past its tick (`Ultra 5 h ahead of pace`), else `all under pace` and the pool's launch state. */
export function runwayHead(accounts: readonly Account[], launches: Exhaustion, now: Date, timeZone?: string): string {
  const names = displayNames(accounts)
  const ahead = accounts.filter((a) => a.kind === 'claude-subscription').flatMap((a) => (['7d', '5h'] as const).flatMap((name) => (subscriptionWindow(a, name, now)?.ahead === true ? [`${names.get(a.key) ?? a.label} ${name === '7d' ? 'week' : '5 h'}`] : [])))
  return ahead.length > 0 ? `${ahead.join(', ')} ahead of pace` : `all under pace · ${poolHeadline(launches, timeZone)}`
}


/** True when the pool is out, or has under 2 hours left at the launch cap. */
export function poolIsHot(launches: Exhaustion): boolean {
  return launches.kind === 'out' || (launches.kind === 'in' && launches.hours < HOT_UNDER_HOURS)
}


const DAY_MS = 24 * HOUR_MS
const DEFAULT_LAUNCH_CAP = 70

interface CapacityMargin {
  /** Days the Claude accounts can keep running automation under their launch caps, less the days left until the first weekly reset; null with no pace. Negative: the caps arrive that many days early. */
  days: number | null
  /** The number as printed: `+1.5 d`, `−2 d`, or `–` with no pace. */
  text: string
  /** Red when negative, amber under +1 d, `ok` otherwise, `none` with no pace. */
  tone: 'red' | 'amber' | 'ok' | 'none'
  /** The account with the least room under its cap and the reset day: `Team 1 at 88% of its 70% cap · resets Sun`. */
  meta: string
}

const oneDecimal = (n: number): string => String(Number(n.toFixed(1)))

/**
 * docketship#5026 (reqts/home-hierarchy.md, Capacity hero): the margin before the weekly reset. The headroom is each Claude account's launch cap (`reserve.accounts[].launchCap`: 100 minus
 * the owner's measured reserve once 14 days of thread usage exist, else 70) less its used week, summed; the pace is the pool's fitted 7-day slope. Null with no Claude account that has a 7-day window.
 */
export function capacityMargin(runway: RunwayResponse, now: Date, timeZone?: string): CapacityMargin | null {
  const nowMs = now.getTime()
  const caps = new Map(runway.reserve.accounts.map((a) => [a.key, a]))
  const rooms = runway.accounts.flatMap((a) => {
    const week = a.kind === 'claude-subscription' ? a.windows.find((w) => w.name === '7d') : undefined
    return week === undefined ? [] : [{ label: a.label, used: week.usedPct, cap: caps.get(a.key)?.launchCap ?? DEFAULT_LAUNCH_CAP, reservePct: caps.get(a.key)?.reservePct ?? null, resetAt: week.resetAt }]
  })
  const resets = rooms.flatMap((r) => (r.resetAt !== null && Date.parse(r.resetAt) > nowMs ? [r.resetAt] : []))
  if (rooms.length === 0 || resets.length === 0) return null
  const firstReset = resets.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b))
  const daysLeft = (Date.parse(firstReset) - nowMs) / DAY_MS
  const headroom = rooms.reduce((sum, r) => sum + Math.max(0, r.cap - r.used), 0)
  const slope = runway.pool.inputs.slope7dPctPerH
  const tightest = rooms.reduce((a, b) => (b.cap - b.used < a.cap - a.used ? b : a))
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'short', ...(timeZone === undefined ? {} : { timeZone }) }).format(new Date(firstReset))
  const state = tightest.used >= tightest.cap ? `${tightest.label} over cap` : `${tightest.label} at ${Math.round(tightest.used)}% of its ${Math.round(tightest.cap)}% cap`
  const reserved = runway.reserve.measured && tightest.reservePct !== null ? ` · ${Math.round(tightest.reservePct)}% reserved for you` : ''
  const meta = `${state} · resets ${day}${reserved}`
  const days = headroom <= 0 ? -daysLeft : slope === null || slope <= 0 ? null : headroom / slope / 24 - daysLeft
  if (days === null) return { days: null, text: '–', tone: 'none', meta }
  const text = days < 0 ? `−${oneDecimal(-days)} d` : `+${oneDecimal(days)} d`
  return { days, text, tone: days < 0 ? 'red' : days < 1 ? 'amber' : 'ok', meta }
}
