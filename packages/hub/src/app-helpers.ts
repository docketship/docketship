/** #473: the default wait for T3 to list a Start's new thread. */
export const FOCUS_WAIT = { timeoutMs: 5000, intervalMs: 250 }

/** The ops whose first message is an `-issue` template: they need the issue's repo and number. */
export const ISSUE_BOUND_OPS: ReadonlySet<string> = new Set(['start', 'answer', 'answer-with-text', 'review', 'approve', 'unblock'])
