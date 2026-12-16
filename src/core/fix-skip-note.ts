import { fixNote, fixNoteText, payloadFromFixNote } from '../../packages/contracts/src/index.ts'
import { isClaudeAuthError } from './auth-error.js'
import { NEEDS_PERSON } from './legacy-fix-note.js'
import type { Row } from './model.js'
import { providerQuotaOf, type ProviderQuota } from './quota-error.js'

/** The note of a red PR row the Fix scan picks (`scanFixes` in src/launch/autostart.ts). A reader with no slot limits of its own (the hub) drops it, since the bridge's caps decide whether the pick launches. */
export const PICKED_NOTE = 'Fix launches on the next tick'

/** docketship#4808: the note of a red PR row busy on a Fix launch T3 never listed, whose relaunch is spent: no Fix launches again on that head sha. `classifyFixNote` (src/core/red-card.ts) reads it back. */
export const RELAUNCH_LOST_NOTE = fixNote('Fix thread is not listed in T3 after its relaunch', { kind: 'relaunch-lost', note: 'Fix thread is not listed in T3 after its relaunch', cause: 'not-listed' })

/** docketship#4984: the same for a red PR row busy on a Review launch T3 never listed, whose one relaunch is spent. `classifyFixNote` reads it as `relaunch-lost`, so `fix-clear` counts the row as gated. */
export const REVIEW_RELAUNCH_LOST_NOTE = fixNote('Review thread is not listed in T3 after its relaunch', { kind: 'relaunch-lost', note: 'Review thread is not listed in T3 after its relaunch', cause: 'unknown' })

/** docketship#5439: the note of a red PR row whose last thread ended `errored` on a provider quota message. `classifyFixNote` (src/core/red-card.ts) reads it back as `quota`, so `fix-clear` counts the row as gated. */
export const quotaEndNote = (provider: string, resetAt: string | null): string =>
  fixNote(`Thread stopped on the ${provider} quota (${resetAt === null ? 'reset time not reported' : `resets ${resetAt}`})`, { kind: 'quota', provider, ...(resetAt === null ? {} : { resetAt }) })

/** docketship#5439: the provider quota the row's last thread ended `errored` on, or null for every other ending. */
export const providerQuotaEndOf = (row: Row): ProviderQuota | null => {
  if (row.state.kind !== 'busy' || row.state.work.kind !== 'ended') return null
  const { ending } = row.state.work
  return ending.kind === 'errored' && typeof ending.error === 'string' ? providerQuotaOf(ending.error) : null
}

/** docketship#5521: the note of a red PR row whose last thread ended `errored` on a Claude authentication error. `classifyFixNote` (src/core/red-card.ts) reads it back as `auth`, so `fix-clear` counts the row as gated. */
export const AUTH_END_NOTE = fixNote("Thread stopped: Claude could not sign in (run `claude auth login` on the thread's machine)", { kind: 'auth' })

/** docketship#5521: true when the row's last thread ended `errored` on a Claude authentication error; a Fix thread would end on it again until the owner signs in. */
export const claudeAuthEndOf = (row: Row): boolean => {
  if (row.state.kind !== 'busy' || row.state.work.kind !== 'ended') return false
  const { ending } = row.state.work
  return ending.kind === 'errored' && typeof ending.error === 'string' && isClaudeAuthError(ending.error)
}

/** docketship#4679: the clause a spent-cap note carries when one more Fix starts once the PR's base branch moves past the commit it names. */
const retryClause = (branch: string, tip: string): string => `; one more once ${branch} moves past ${tip.slice(0, 7)}`

/** `note` with the clause saying one more Fix starts once `branch` moves past `tip`. A spent-cap note keeps its payload and names the retry in it; any other note reads as plain text, as it did before the payloads. */
export function withRetryClause(note: string, branch: string, tip: string): string {
  const text = `${fixNoteText(note)}${retryClause(branch, tip)}`
  const payload = payloadFromFixNote(note)
  return payload?.kind === 'spent' ? fixNote(text, { ...payload, retry: { branch, base: tip.slice(0, 7) } }) : text
}

/** docketship#4832: the note of a red PR row whose escalated Fix, or that Fix's relaunch, a merge hold stops. `holds` are `mergeHoldListHolds`' reasons. */
export const mergeHeldNote = (holds: readonly string[]): string => fixNote(`merge hold (${holds.join(', ')}): the escalated Fix goes out once the hold lifts`, { kind: 'merge-held', holds: holds.join(', ') })

/**
 * docketship#3208: whether a red PR row's skip note names a hold that only a person clears: a blocking label on the closing story or the PR (`story #30 needs-decision`,
 * `PR #91 ready-for-human`) or a spent launch cap (`3 Fix launches spent`, `3 conflict-only Fix launches in a row`). The other notes (a full bridge, the hourly budget, a deferral, a stacked PR, a spent head sha) end by themselves.
 * REGEX-262: the display text is read through src/core/legacy-fix-note.ts, which a typed `story-wait` or `pr-label` payload cannot stand in for: a story label with no payload kind of its own (`ready-for-human`) also holds the PR.
 */
export function fixSkipNeedsPerson(note: string): boolean {
  return NEEDS_PERSON.test(fixNoteText(note))
}
