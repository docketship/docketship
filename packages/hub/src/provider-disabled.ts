/** T3's refusal of a message whose provider instance the thread's project has disabled (owner, 2026-11-15: a reply on prediction PR #2030 picked `claudeAgent_2`). */
export const isProviderDisabled = (error: unknown): boolean => error instanceof Error && /Provider instance "[^"]+" is disabled for project/.test(error.message)
