// docketship#4773: the text of the hold a PR reads while an issue it closes has an open `blocked_by` link, and the readers of that text. Pure.

const PREFIX = 'blocked by '

export const blockerHoldOf = (ref: string): string => `${PREFIX}${ref}`

/** docketship#4829: what a hold names for the blockers GitHub counts and does not list. They have no ref. */
export const UNLISTED_BLOCKER = 'an issue GitHub does not list'

/** docketship#4847: the blocker ref for the blockers GitHub counts and does not list on one issue. They have no ref of their own, so it names the issue they block. */
export const unlistedBlockerOf = (issue: { repo: string; number: number }): string => `${UNLISTED_BLOCKER} (it blocks ${issue.repo}#${issue.number})`

/** Whether `ref`, a blocker hold's ref, stands for blockers GitHub counts and does not list. */
export const isUnlistedBlocker = (ref: string): boolean => ref.startsWith(UNLISTED_BLOCKER)

/** The blocker's ref when `hold` is a blocker hold, else null. */
export const blockerOfHold = (hold: string): string | null => (hold.startsWith(PREFIX) ? hold.slice(PREFIX.length) : null)

/** The blockers' refs when every hold of `holds` is a blocker hold, else null. Such a PR waits on those issues: it lifts with no step by a person. */
export function onlyBlockers(holds: readonly string[]): string[] | null {
  const refs = holds.flatMap((hold) => blockerOfHold(hold) ?? [])
  return refs.length > 0 && refs.length === holds.length ? refs : null
}
