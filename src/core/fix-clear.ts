// docketship#2885, docketship#370: the clear-day rule of epic #80, shared by `docketship fix-clear` (the CLI) and the hub's own clear-day record (`packages/hub/src/clear-day.ts`).
// A day with 20 or more `develop` merges is a fair test of the Fix section; it is clear when no needs-you Fix row holds a PR whose only reasons are a conflict or a red check that a Fix thread can clear.
// This module is pure: the caller reads the rows and the merge list.
import { classifyFixNote } from './red-card.js'

/** A day with this many develop merges is one the Fix section is a fair test on (epic #1602's `## Done when`). */
export const MIN_MERGES = 20
/** The branch whose merges count. */
const MERGE_BASE = 'develop'

/** The reasons on a red PR that a Fix thread clears: a failed check or a merge conflict. */
const CLEARABLE = new Set(['checks', 'conflict'])

/** The Fix-note classes (`classifyFixNote`) whose Fix waits on a person, on the launch cap, on a spent relaunch, on a provider quota (docketship#5439), on a Claude sign-in (docketship#5521) or on the new-PR wait (docketship#342): a Fix thread alone does not clear the row (docketship#3260, `reqts/auto-fix.md`). */
const GATED_NOTE_KINDS = new Set(['story-wait', 'spent', 'attempts-spent', 'asked-james', 'asked-person', 'pr-label', 'done-when-rewrite', 'relaunch-lost', 'merge-held', 'hygiene-one-fix', 'quota', 'auth', 'new-pr-wait'])

export interface BlockingRow {
  ref: string
  reasons: string[]
  /** True when the row's thread is live and asking a question (docketship#329), or the row's Fix note says a person (a held or blocked story, a merge hold the Fix asked the owner to press or one that stops the escalated Fix, a person the Fix ended waiting on) or the spent launch cap gates its Fix. A provider quota end gates it too (docketship#5439), and so does a Claude authentication end (docketship#5521). */
  gated: boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * docketship#329: a row whose thread is live and asking a question waits on that answer, and the Fix scan launches nothing on a busy row (src/launch/autostart.ts),
 * so it writes the row no note. A question that quotes the hub's credential 403 still sorts the card into the `fix` lane (src/core/present.ts).
 */
const isAsking = (state: unknown): boolean => isRecord(state) && state.kind === 'busy' && isRecord(state.work) && state.work.kind === 'asking'

/** A needs-you Fix row for a PR whose reasons are all clearable and whose base is no other open PR's branch; null for every other row. `gated` marks the row `fixNote` says a person or the launch cap holds. */
export function blockingOf(row: unknown): BlockingRow | null {
  if (!isRecord(row) || row.kind !== 'pr' || typeof row.key !== 'string') return null
  const presentation = row.presentation
  if (!isRecord(presentation) || presentation.section !== 'needs-you' || presentation.need !== 'fix') return null
  const state = row.state
  const facts = isRecord(state) ? state.facts : undefined
  if (!isRecord(facts) || facts.kind !== 'red' || !Array.isArray(facts.why) || facts.why.length === 0) return null
  // A stacked PR's Fix waits for its base to merge (epic #1602, "A PR whose base is another open PR's branch gets no Fix until that base merges").
  if (facts.stackedOn !== undefined) return null
  const reasons = facts.why.filter((w): w is string => typeof w === 'string')
  if (reasons.length !== facts.why.length || !reasons.every((r) => CLEARABLE.has(r))) return null
  const note = typeof row.fixNote === 'string' ? row.fixNote : null
  return { ref: row.key.replace(/^[a-z]+:/, ''), reasons, gated: GATED_NOTE_KINDS.has(classifyFixNote(note).kind) || isAsking(state) }
}

/** The `gh` arguments that list the merges into `develop` on or after UTC `day` (`YYYY-MM-DD`), at most 500. */
export function mergeListArgs(repo: string, day: string): string[] {
  return ['pr', 'list', '--repo', repo, '--state', 'merged', '--base', MERGE_BASE, '--search', `merged:>=${day}`, '--json', 'number', '--limit', '500']
}

/** The number of merges in `gh pr list --json number` output; throws when the output is no list. */
export function countMerges(repo: string, stdout: string): number {
  const parsed: unknown = JSON.parse(stdout)
  if (!Array.isArray(parsed)) throw new Error(`gh pr list for ${repo} did not answer a list`)
  return parsed.length
}
