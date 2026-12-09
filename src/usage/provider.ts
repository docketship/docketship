// #3314: one account's usage as the hub stores it, and the interface each source of readings implements. #3448: the `t3` provider (T3's signed-in accounts, merged across machines) and the
// `openrouter` provider are the sources; `cswap list` no longer feeds the runway.
type UsageWindowName = '5h' | '7d' | '7d-model' | 'week-allowance'
export type UsageKind = 'claude-subscription' | 'openrouter' | 'antigravity'

export interface UsageWindow {
  name: UsageWindowName
  /** What a `7d-model` line shows: the model the weekly limit covers, in the source's words. Never read to classify a window. */
  label?: string
  usedPct: number
  /** ISO time the window resets; null when the source printed none. */
  resetAt: string | null
}

/** The machine and T3 provider instance a reading came from. */
export interface AccountSource {
  machineId: string
  instanceId: string
}

export interface AccountUsage {
  /** The account's stable id: `identityKeyOf` for a T3 account, a salted hash of the key's identity for OpenRouter. Holds no part of an email. */
  key: string
  label: string
  kind: UsageKind
  /** The windows the source read. Empty for an account that has no reading, such as a T3 instance with no usage snapshot yet. */
  windows: UsageWindow[]
  /** Dollars spent this period, for a source that meters spend. */
  spendUsd?: number
  /** Dollars left in the period, for a source that meters spend (#3452: the Runway card's API rows read it). */
  remainingUsd?: number
  /** The machines and T3 instances that read the account, the one whose reading the windows hold first. Absent for a source that is not T3. */
  sources?: AccountSource[]
}

export interface UsageProvider {
  /** The newest reading of every account this provider knows; empty when it has none. */
  sample(): Promise<AccountUsage[]>
}
