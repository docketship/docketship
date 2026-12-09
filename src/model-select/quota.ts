import type { WeeklyBudget } from './openrouter-week.js'
import type { Lane } from './types.js'

/**
 * The lane a provider instance serves: Claude Code is the Claude lane, opencode is the OpenRouter lane. A Claude account instance is named
 * `claudeAgent_<name>` (#808), and it is still the Claude lane; reading only the bare `claudeAgent` left a quota failure on an account
 * instance with no lane, so the lane never lifted.
 */
export function laneOfInstance(instanceId: string): Lane | null {
  if (instanceId === 'claudeAgent' || instanceId.startsWith('claudeAgent_')) return 'claude'
  if (instanceId === 'opencode') return 'openrouter'
  return null
}

/** One fact about a lane: a launch on it hit a quota error (`quota`), or a launch on it worked (`ok`). */
export interface LaneEvent {
  lane: Lane
  kind: 'quota' | 'ok'
  at: string
  resetAt: string | null
}

export interface LaneBlock {
  /** The instant the block ends. */
  until: string
}

/** A quota error with no reset time blocks its lane this long, then one launch probes it. */
export const PROBE_AFTER_MS = 3_600_000

/**
 * The lanes no new launch may pick at `now`: a lane whose newest event is a quota error that its reset time (or, with none, the probe
 * delay) has not passed. A later `ok` event on the lane lifts the block.
 */
export function blockedLanes(events: readonly LaneEvent[], now: Date): Partial<Record<Lane, LaneBlock>> {
  const newest = new Map<Lane, LaneEvent>()
  for (const event of events) {
    const held = newest.get(event.lane)
    if (held === undefined || Date.parse(event.at) >= Date.parse(held.at)) newest.set(event.lane, event)
  }
  const blocked: Partial<Record<Lane, LaneBlock>> = {}
  for (const [lane, event] of newest) {
    if (event.kind !== 'quota') continue
    const until = event.resetAt !== null && !Number.isNaN(Date.parse(event.resetAt)) ? Date.parse(event.resetAt) : Date.parse(event.at) + PROBE_AFTER_MS
    if (until > now.getTime()) blocked[lane] = { until: new Date(until).toISOString() }
  }
  return blocked
}

/** What `GET /api/v1/key` says about the OpenRouter key; `limitRemaining` is USD, null for a key with no limit. */
export interface OpenRouterKey {
  limitRemaining: number | null
  /** #3316: the key's lifetime `usage` in USD, when the body carries it. */
  usage?: number
  /** #3316: this week's allowance and spend, when the key reports a weekly budget or the config names an allowance. */
  weekly?: WeeklyBudget
  /** docketship#3448: what identifies the key across machines: its `label` and `workspace_id` from `GET /api/v1/key`. Hashed by the hub before it is stored; absent when the body has no label. */
  keyId?: string
}

/** One launch asks OpenRouter for up to this many output tokens (the 131072 in the 2026-10-24 errors). */
export const LAUNCH_MAX_TOKENS = 131_072
/** USD per million output tokens used to turn the key's remaining credit into tokens; set above the table's flash-model prices. */
export const OUTPUT_USD_PER_MTOK = 3

/** True when the key can afford one launch's `maxTokens`, and (#3316) so can the week's remaining allowance. An unread key (null) has room: unknown credit is not empty credit. */
export function openRouterHasRoom(key: OpenRouterKey | null, maxTokens: number = LAUNCH_MAX_TOKENS, usdPerMTok: number = OUTPUT_USD_PER_MTOK): boolean {
  if (key === null) return true
  const cost = (maxTokens * usdPerMTok) / 1_000_000
  if (key.weekly !== undefined && key.weekly.remainingUsd < cost) return false
  return key.limitRemaining === null || key.limitRemaining >= cost
}
