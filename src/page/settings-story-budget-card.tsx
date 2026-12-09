import type { StoryBudgetLimits } from '../budget/story-budget-limits.js'


export type BudgetDraft = Record<keyof StoryBudgetLimits, string>

export const FIELDS: Array<{ field: keyof StoryBudgetLimits; label: string; whole: boolean }> = [
  { field: 'launches', label: 'Launches per story', whole: true },
  { field: 'turns', label: 'Turns per story', whole: true },
  { field: 'hours', label: 'Hours per story', whole: false },
]

export const toDraft = (limits: StoryBudgetLimits): BudgetDraft => ({ launches: String(limits.launches), turns: String(limits.turns), hours: String(limits.hours) })

/** Each limit must be a positive number; launches and turns must also be whole (`StoryBudgetSaveSchema`). Returns the limits, or the first field's problem. */
export function parseDraft(draft: BudgetDraft): { ok: true; limits: StoryBudgetLimits } | { ok: false; problem: string } {
  const limits: StoryBudgetLimits = { launches: 0, turns: 0, hours: 0 }
  for (const { field, label, whole } of FIELDS) {
    const text = draft[field].trim()
    const n = Number(text)
    if (text === '' || !Number.isFinite(n) || n <= 0 || (whole && !Number.isInteger(n))) return { ok: false, problem: `${label} must be ${whole ? 'a whole number' : 'a number'} above 0.` }
    limits[field] = n
  }
  return { ok: true, limits }
}

