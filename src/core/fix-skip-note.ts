import { isClaudeAuthError } from './auth-error.js'
import type { Row } from './model.js'
import { providerQuotaOf, type ProviderQuota } from './quota-error.js'
import { BLOCKING_LABELS } from './retry.js'

/** The note of a red PR row the Fix scan picks (`scanFixes` in src/launch/autostart.ts). A reader with no slot limits of its own (the hub) drops it, since the bridge's caps decide whether the pick launches. */
export const PICKED_NOTE = 'Fix launches on the next tick'

/** docketship#4808: the note of a red PR row busy on a Fix launch T3 never listed, whose relaunch is spent: no Fix launches again on that head sha. `classifyFixNote` (src/core/red-card.ts) reads it back. */
export const RELAUNCH_LOST_NOTE = 'Fix thread is not listed in T3 after its relaunch'

/** docketship#4984: the same for a red PR row busy on a Review launch T3 never listed, whose one relaunch is spent. `classifyFixNote` reads it as `relaunch-lost`, so `fix-clear` counts the row as gated. */
export const REVIEW_RELAUNCH_LOST_NOTE = 'Review thread is not listed in T3 after its relaunch'

/** docketship#5439: the note of a red PR row whose last thread ended `errored` on a provider quota message. `classifyFixNote` (src/core/red-card.ts) reads it back as `quota`, so `fix-clear` counts the row as gated. */
export const quotaEndNote = (provider: string, resetAt: string | null): string => `Thread stopped on the ${provider} quota (${resetAt === null ? 'reset time not reported' : `resets ${resetAt}`})`

/** The {@link quotaEndNote} of a row, as a regex that captures the provider and, when the note names one, the reset instant. */
export const QUOTA_END = /^Thread stopped on the (.+) quota \((?:resets (\S+)|reset time not reported)\)$/

/** docketship#5439: the provider quota the row's last thread ended `errored` on, or null for every other ending. */
export const providerQuotaEndOf = (row: Row): ProviderQuota | null => {
  if (row.state.kind !== 'busy' || row.state.work.kind !== 'ended') return null
  const { ending } = row.state.work
  return ending.kind === 'errored' && typeof ending.error === 'string' ? providerQuotaOf(ending.error) : null
}

/** docketship#5521: the note of a red PR row whose last thread ended `errored` on a Claude authentication error. `classifyFixNote` (src/core/red-card.ts) reads it back as `auth`, so `fix-clear` counts the row as gated. */
export const AUTH_END_NOTE = "Thread stopped: Claude could not sign in (run `claude auth login` on the thread's machine)"

/** docketship#5521: true when the row's last thread ended `errored` on a Claude authentication error; a Fix thread would end on it again until the owner signs in. */
export const claudeAuthEndOf = (row: Row): boolean => {
  if (row.state.kind !== 'busy' || row.state.work.kind !== 'ended') return false
  const { ending } = row.state.work
  return ending.kind === 'errored' && typeof ending.error === 'string' && isClaudeAuthError(ending.error)
}

const BLOCKING_LABEL_HOLD = new RegExp(`^(?:story|PR) \\S+ (?:${BLOCKING_LABELS.map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`)
/** docketship#4679: the clause a spent-cap note carries when one more Fix starts once the PR's base branch moves past the commit it names. */
export const retryClause = (branch: string, tip: string): string => `; one more once ${branch} moves past ${tip.slice(0, 7)}`

/** The optional {@link retryClause} of a note, as a regex source that captures the branch and the short commit. */
export const RETRY_CLAUSE = '(?:; one more once (\\S+) moves past (\\S+))?'

/** docketship#4832: the note of a red PR row whose escalated Fix, or that Fix's relaunch, a merge hold stops. `holds` are `mergeHoldListHolds`' reasons. */
export const mergeHeldNote = (holds: readonly string[]): string => `merge hold (${holds.join(', ')}): the escalated Fix goes out once the hold lifts`

/** The {@link mergeHeldNote} of a row, as a regex that captures the holds. */
export const MERGE_HELD = /^merge hold \((.+)\): the escalated Fix goes out once the hold lifts$/

const LAUNCHES_SPENT = new RegExp(`^\\d+ (?:conflict-only )?Fix launches? (?:spent|in a row)${RETRY_CLAUSE}$`)

/**
 * docketship#3208: whether a red PR row's skip note names a hold that only a person clears: a blocking label on the closing story or the PR (`story #30 needs-decision`,
 * `PR #91 ready-for-human`) or a spent launch cap (`3 Fix launches spent`, `3 conflict-only Fix launches in a row`). The other notes (a full bridge, the hourly budget, a deferral, a stacked PR, a spent head sha) end by themselves.
 */
export function fixSkipNeedsPerson(note: string): boolean {
  return BLOCKING_LABEL_HOLD.test(note) || LAUNCHES_SPENT.test(note)
}
