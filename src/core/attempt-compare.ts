// reqts/parallel-attempts.md, "The story row shows attempts and a compare view": the compare table's rows, from the attempts a story row carries.
// Pure: no clock, no I/O. It ranks nothing and recommends nothing; the only order it sets is that an attempt with no PR sorts after the rest.
import type { AttemptRow, Checks } from './model.js'
import { workLabel } from './present.js'

export interface CompareEntry {
  index: number;
  model: string;
  /** `owner/repo#N` of the attempt's open PR; null when it has none. */
  pr: string | null;
  diff: { additions: number; deletions: number; files: number } | null;
  checks: Checks | null;
  turns: number;
  /** Why the attempt has no PR; null when it has one. */
  failure: string | null;
  /** docketship#4698: the attempt's PR can be kept (the group is comparing and the attempt has an open PR). */
  keepable: boolean;
}

/** An attempt with no open PR failed: its launch failed, or its thread ended without opening one. */
function failureOf(attempt: AttemptRow): string | null {
  if (attempt.pr !== null) return null
  const { work } = attempt
  return work.kind === 'failed' ? workLabel(work) : 'No PR opened'
}

/** Attempts with a PR first, then the failed ones, each group in attempt order. Red checks are a column of the table, not a failure. */
export function compareEntries(attempts: readonly AttemptRow[]): CompareEntry[] {
  const entries = attempts.map((a): CompareEntry => ({ index: a.index, model: a.model, pr: a.pr, diff: a.diff, checks: a.checks, turns: a.turns, failure: failureOf(a), keepable: a.keepable === true }))
  const failedLast = (e: CompareEntry): number => (e.failure === null ? 0 : 1)
  return entries.sort((a, b) => failedLast(a) - failedLast(b) || a.index - b.index)
}
