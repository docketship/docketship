// REGEX-246: the frozen readers of a red PR row's Fix note (`fixNote`, written by `fixSkipNotes` in src/launch/autostart.ts and `fixEndingNotes` in src/launch/fix-ending.ts) and of a story's `**Parked:**` budget comment.
// The one file that holds these patterns; scripts/lint-regex-baseline.json allowlists it. `src/core/red-card.ts` classifies a note with them.
import { RETRY_CLAUSE } from './fix-skip-note.js'

export const STORY_WAIT = /^story (\S+) (needs-decision|held|blocked|needs [^:]+|deferred)(?:: (.+))?$/
export const NO_PUSH = /^(?:Fix settled with no push|Fix retried on new base, no push|checks rerun once, still red)$/
export const SPENT = new RegExp(`^(\\d+) (?:conflict-only )?Fix launches?(?: spent| in a row)${RETRY_CLAUSE}$`)
export const ATTEMPTS_SPENT = /^Fix attempts: .+/
export const LAUNCH_FAULT = /^(?:Fix thread failed\b|Fix thread is not listed in T3$|checks rerun failed to start$)/
export const STACKED = /^stacked on an open PR$/
export const PR_LABEL = /^PR (#\d+) (\S+)$/
export const PROCESS_WAIT = /^process checks wait on (a reviewer|\S+): (.+)$/
export const DONE_WHEN_REWRITE = /^(story [^\s']+|PR #\d+)'s Done-when has only unrunnable items: it needs the rewrite$/
export const BRIDGE_WAIT = /^(?:bridge full \d+ of \d+|autostart hourly budget spent|Starts wait: .+|waiting on an overlapping auto-merge|cancelled run awaits a rerun: .+)$/
/** The `stopped spending on this story: its hour budget ran out (196.5 of 72 hours)` clause of a story's `**Parked:**` comment, in its first group. */
export const BUDGET_PARK = /stopped spending on this story: (its \w+ budget ran out \([^)]*\))/
