// REGEX-246: the frozen readers of a red PR row's Fix note (`fixNote`, written by `fixSkipNotes` in src/launch/autostart.ts and `fixEndingNotes` in src/launch/fix-ending.ts) and of a story's `**Parked:**` budget comment.
// The one file that holds these patterns; scripts/lint-regex-baseline.json allowlists it. REGEX-262: the writers now end a note with a `docketship:fix-note` marker (packages/contracts/src/fix-note.ts); `legacyFixNoteOf` reads a note that carries none.
import type { FixFaultCause, FixNotePayload } from '../../packages/contracts/src/index.ts'
import { BLOCKING_LABELS } from './retry.js'

/** The optional `; one more once develop moves past 0123456` clause of a spent-cap note, as a regex source that captures the branch and the short commit. */
const RETRY_CLAUSE = '(?:; one more once (\\S+) moves past (\\S+))?'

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
/** The `Thread stopped on the Antigravity quota (resets 2026-12-05T09:00:00.000Z)` note, with the provider and the reset instant (absent when the note says none was reported). */
const QUOTA_END = /^Thread stopped on the (.+) quota \((?:resets (\S+)|reset time not reported)\)$/
const MERGE_HELD = /^merge hold \((.+)\): the escalated Fix goes out once the hold lifts$/
/** docketship#3208: a note naming a hold that only a person clears: a blocking label on the closing story or the PR, or a spent launch cap. */
export const NEEDS_PERSON = new RegExp(`^(?:(?:story|PR) \\S+ (?:${BLOCKING_LABELS.join('|')})|\\d+ (?:conflict-only )?Fix launches? (?:spent|in a row)${RETRY_CLAUSE})$`)

const FIX_ENDED = /^Fix ended WAITING ON (\w+)(?::?\s*(.*))?$/i
const PR_NUMBER = /#\d+/
const RELAUNCH_LOST = 'Fix thread is not listed in T3 after its relaunch'
const REVIEW_RELAUNCH_LOST = 'Review thread is not listed in T3 after its relaunch'
const AUTH_END = "Thread stopped: Claude could not sign in (run `claude auth login` on the thread's machine)"
const HYGIENE_ONE_FIX = 'hygiene still red after its one automatic Fix'
/** docketship#2, #342: the prose note of a PR inside the new-PR wait (`NEW_PR_NOTE` in src/launch/autostart.ts); an older hub writes it with no marker. */
const NEW_PR_WAIT = 'this PR opened minutes ago; its author thread may not have linked it yet'

/** Why a launch-fault note says the Fix did not start. */
function faultCauseOf(note: string): FixFaultCause {
  if (/^checks rerun failed to start/.test(note)) return 'rerun-not-started'
  if (/^Fix thread is not listed in T3/.test(note)) return 'not-listed'
  if (/workspace folder no longer exists/.test(note)) return 'workspace-gone'
  if (/could not authenticate/i.test(note)) return 'auth'
  return 'unknown'
}

/** The wait kind and the text an old `Fix ended WAITING ON <kind>: <text>` note carries; null for any other note. */
function readFixEnded(text: string): { kind: string; text: string } | null {
  const found = FIX_ENDED.exec(text)
  return found === null ? null : { kind: found[1]!.toLowerCase(), text: found[2] ?? '' }
}

/** The payload an old prose Fix note stands for; null for a note no old pattern names. `text` is the note's display text, with no marker. */
export function legacyFixNoteOf(text: string): FixNotePayload | null {
  const story = STORY_WAIT.exec(text)
  if (story !== null) return { kind: 'story-wait', story: story[1]!, state: story[2]!, ...(story[3] === undefined ? {} : { reason: story[3] }) }
  const spent = SPENT.exec(text)
  if (spent !== null) return { kind: 'spent', runs: Number(spent[1]), ...(spent[2] === undefined || spent[3] === undefined ? {} : { retry: { branch: spent[2], base: spent[3] } }) }
  if (NO_PUSH.test(text)) return { kind: 'no-push', note: text }
  if (ATTEMPTS_SPENT.test(text)) return { kind: 'attempts-spent', note: text }
  if (LAUNCH_FAULT.test(text)) return { kind: 'launch-fault', note: text, cause: faultCauseOf(text) }
  if (text === RELAUNCH_LOST || text === REVIEW_RELAUNCH_LOST) return { kind: 'relaunch-lost', note: text, cause: faultCauseOf(text) }
  if (text === AUTH_END) return { kind: 'auth' }
  const quota = QUOTA_END.exec(text)
  if (quota !== null) return { kind: 'quota', provider: quota[1]!, ...(quota[2] === undefined ? {} : { resetAt: quota[2] }) }
  if (text === HYGIENE_ONE_FIX) return { kind: 'hygiene-one-fix' }
  if (text === NEW_PR_WAIT) return { kind: 'new-pr-wait' }
  const ended = readFixEnded(text)
  if (ended?.kind === 'james') return { kind: 'asked-james', text: ended.text }
  if (ended?.kind === 'person') return { kind: 'asked-person', text: ended.text }
  if (ended?.kind === 'merge') return { kind: 'waits-on-pr', ref: PR_NUMBER.exec(ended.text)?.[0] ?? null }
  if (STACKED.test(text)) return { kind: 'waits-on-pr', ref: null }
  const prLabel = PR_LABEL.exec(text)
  if (prLabel !== null && BLOCKING_LABELS.includes(prLabel[2]!)) return { kind: 'pr-label', pr: prLabel[1]!, label: prLabel[2]! }
  const rewrite = DONE_WHEN_REWRITE.exec(text)
  if (rewrite !== null) return { kind: 'done-when-rewrite', subject: rewrite[1]! }
  const held = MERGE_HELD.exec(text)
  if (held !== null) return { kind: 'merge-held', holds: held[1]! }
  if (BRIDGE_WAIT.test(text)) return { kind: 'bridge-wait', wait: text }
  const process = PROCESS_WAIT.exec(text)
  if (process !== null) return { kind: 'process-wait', who: process[1]!, checks: process[2]!.split(', ') }
  return null
}
