// docketship#1073, #2347: the story budget's limits, their defaults and the shared pref that overrides them. Only zod is imported, so the hub's schema module and the setup page can load it.
import { z } from 'zod'

export interface StoryBudgetLimits {
  launches: number
  turns: number
  hours: number
}

/** Source: `picker.db` launches per story p99 6, T3 provider turns per story p99 29, and 257 of 274 multi-launch stories spanning under 72 hours (2026-10-29). */
export const DEFAULT_STORY_BUDGET: StoryBudgetLimits = { launches: 8, turns: 50, hours: 72 }

/** docketship#2347: the shared pref the setup page writes the story budget to, a JSON object with any of `launches`, `turns` and `hours`. A limit it leaves out is the default. */
export const STORY_BUDGET_KEY = 'settings:story-budget'

/** One saved story budget: each limit a positive number (hours may be fractional). */
export const StoryBudgetSaveSchema = z.strictObject({
  launches: z.number().int().positive().optional(),
  turns: z.number().int().positive().optional(),
  hours: z.number().positive().optional(),
})

/** The limits the shared prefs name over the defaults, whether a pref overrides them, and why a saved value is not used (the defaults then apply). Pure. */
export function storyBudgetFromPrefs(held: Readonly<Record<string, string>>): { limits: StoryBudgetLimits; overridden: boolean; problems: string[] } {
  const raw = held[STORY_BUDGET_KEY]
  if (raw === undefined) return { limits: DEFAULT_STORY_BUDGET, overridden: false, problems: [] }
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (error) {
    return { limits: DEFAULT_STORY_BUDGET, overridden: false, problems: [`${STORY_BUDGET_KEY}: ${(error instanceof Error ? error.message : String(error))}`] }
  }
  const parsed = StoryBudgetSaveSchema.safeParse(value)
  if (!parsed.success) return { limits: DEFAULT_STORY_BUDGET, overridden: false, problems: [`${STORY_BUDGET_KEY}: ${parsed.error.message.slice(0, 200)}`] }
  return { limits: { ...DEFAULT_STORY_BUDGET, ...parsed.data }, overridden: true, problems: [] }
}

