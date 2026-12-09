export const TIERS = ['menial', 'daily', 'deep'] as const
export type Tier = (typeof TIERS)[number]

/** docketship#5100: what a story is about. The table splits `daily` by kind; menial and deep keep one row each. */
export const KINDS = ['coding', 'general'] as const
export type Kind = (typeof KINDS)[number]

/** The table's rows: a tier, split by kind where the split changes the model. */
export const CATEGORIES = ['menial', 'daily-coding', 'daily-general', 'deep'] as const
export type Category = (typeof CATEGORIES)[number]

/** What a stored table may name. A bare `daily` predates the kind split and applies to both daily rows. */
export const TABLE_KEYS = ['menial', 'daily', 'daily-coding', 'daily-general', 'deep'] as const
type TableKey = (typeof TABLE_KEYS)[number]
export const LANES = ['claude', 'openrouter'] as const
export type Lane = (typeof LANES)[number]

export interface SelectedModel {
  instanceId: string
  model: string
  options?: { id: string; value: string | boolean }[]
}

export type ModelTable = Record<Category, Record<Lane, SelectedModel>>

/** The `modelSelect` block of the bridge config: both keys are optional overrides of the defaults. */
export interface ModelSelectConfig {
  /**
   * The active claude-swap account keeps the Claude lane while its 7-day usage is below this percent and its 5-hour window
   * has room. Default 70.
   */
  threshold?: number
  /** #808: claude-swap account email -> T3 instance id; overrides the mapping derived from the T3 provider cache. */
  accounts?: Record<string, string>
  /**
   * #1186: true lets an Auto pick (and a quota relaunch) move to the OpenRouter lane (opencode) when no Claude account has room.
   * Unset or false keeps every pick on the Claude lane.
   */
  overflow?: boolean
  table?: { [K in TableKey]?: { [L in Lane]?: SelectedModel } }
  /** docketship#5100: `owner/repo` (any case) -> kind. A `kind:general` or `kind:coding` label on the issue wins over this entry. */
  kinds?: Record<string, Kind>
  /** docketship#3835: the model of the one escalated Fix a red PR gets after its Fix and Fix retry both ended with no push. Unset: the strongest Claude cell the table holds (the `deep` tier's `claude` lane). */
  escalation?: SelectedModel
}

export interface Account {
  name: string
  /** 7-day usage in percent, or null when the account block has neither a `7d:` line nor a `last seen N% used` note. */
  sevenDayPercent: number | null
  /**
   * The 5-hour window's usage in percent, or null/absent when the block has no `5h:` line. An account at 100% has no tokens for
   * another launch until the window resets, whatever its 7-day percent says.
   */
  sessionPercent?: number | null
  /** #873: true when `sevenDayPercent` came from the `last seen N% used` note an account in a sentinel state prints in place of its usage rows. */
  fromLastSeen?: true
  /** The sentinel line claude-swap printed instead of live usage rows (`re-login needed`, `token expired`, a dead refresh token). */
  sentinel?: string
  /** Effective per-account 7-day launch cap from `ownerReserve` (includes saved threshold + active-hours decay). Overrides the flat `threshold` when present. */
  launchCap?: number
}

export interface Selection {
  modelSelection: SelectedModel
  tier: Tier
  tierSource: 'jev' | 'rule'
  /** docketship#5100: the kind the pick ran on. */
  kind: Kind
  lane: Lane
  /** The 7-day percents read from `claude-swap list`, empty when the lane fell back. */
  percents: number[]
  /** docketship#4943: where `percents` came from: the hub's stored readings or `claude-swap list`. Absent on a Selection built before the field existed. */
  usageSource?: 'hub' | 'claude-swap'
  /** Why a fallback happened (Jev unavailable, claude-swap unreadable), in order. */
  notes: string[]
  /** #851: the OpenRouter key's remaining USD credit read on this pick; null for a key with no limit, absent when no key was read. */
  openRouterCreditUsd?: number | null
  /** #3316: USD left of this week's OpenRouter allowance on this pick; absent when the key reports no weekly budget and the config names no allowance. */
  openRouterWeekRemainingUsd?: number
}
