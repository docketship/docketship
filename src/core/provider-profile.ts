import type { SelectedModel } from '../model-select/types.js'

/**
 * docketship#1076: what a provider's harness gives a thread. A brief renders from it, and the bridge enforces
 * the budget, the ask gate and the stop cap itself for a thread whose provider has no `stopHook`.
 * `stopHook: false` means the provider runs no Claude Code hooks at all (Stop, PreToolUse), so `ask-gate` and `goal-stop-cap` never see it.
 */
export interface ProviderProfile {
  /** The harness takes `/goal <condition>` and re-prompts the thread until the condition holds. */
  slashGoal: boolean
  /** The harness runs Stop and PreToolUse hooks (`src/hooks/*`). */
  stopHook: boolean
  /** The thread has an AskUserQuestion tool that reaches the owner. */
  askTool: boolean
  /** The thread reaches T3's MCP tools (`watch_pull_request`, `t3_background_wait`, `request_secret`). */
  mcp: boolean
}

export const FULL_PROFILE: ProviderProfile = { slashGoal: true, stopHook: true, askTool: true, mcp: true }
/** A provider with none of the Claude Code harness. Also the profile of a provider this table does not name. */
export const BARE_PROFILE: ProviderProfile = { slashGoal: false, stopHook: false, askTool: false, mcp: false }

/** The providers `src/model-select/table.ts` routes to today, keyed by T3 driver. New providers are out of scope (#1076 Won't). */
export const PROVIDER_PROFILES = {
  claudeAgent: FULL_PROFILE,
  opencode: BARE_PROFILE,
} as const satisfies Record<string, ProviderProfile>

/**
 * The profile of the provider a launch's model selection names. A Claude account's T3 instance id can be any string
 * (the #808 accounts map), so a `claude-` model slug counts as Claude whatever its instance id says.
 * `undefined` (no model recorded) is the T3 default, Claude. Any other provider gets the bare profile.
 */
export function profileFor(model: Pick<SelectedModel, 'instanceId' | 'model'> | undefined): ProviderProfile {
  if (model === undefined) return FULL_PROFILE
  if (model.instanceId === 'claudeAgent' || model.model.startsWith('claude-')) return PROVIDER_PROFILES.claudeAgent
  if (model.instanceId === 'opencode') return PROVIDER_PROFILES.opencode
  return BARE_PROFILE
}
