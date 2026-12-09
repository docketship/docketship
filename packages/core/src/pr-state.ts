// prState: a PR's facts from the ordered rows. Pure: no I/O, no clock read; `now` is an argument.
import type { PrFacts } from '../../../src/core/model.ts'
import { PR_ROWS, withReadyChecks, type PrFactsInput, type PrRow, type PrStateName } from './pr-rows.ts'

export interface PrEvaluation {
  /** The first row whose predicate matched. */
  row: PrRow;
  facts: PrFacts;
}

/** Walks the rows in order and keeps the first match. */
export function evaluatePr(given: PrFactsInput, now: Date): PrEvaluation {
  // docketship#4081: with `checks.ready` set, the head's checks are the ready contexts alone, as `prFacts` reads them.
  const input = { ...given, pr: withReadyChecks(given.pr, given.policy.checks) }
  for (const row of PR_ROWS) {
    const hit = row.when(input, now)
    if (hit !== null) return { row, facts: hit }
  }
  throw new Error('no PR row matched; the last row always matches')
}

/** Equals `prFacts(...)` for the same inputs. */
export const prState = (input: PrFactsInput, now: Date): PrFacts => evaluatePr(input, now).facts

/** The state name for a PR's facts. The snapshot holds open PRs only, so `closed` has no state. */
export function prStateName(f: PrFacts): PrStateName {
  switch (f.kind) {
    case 'closing-closed': return 'ClosingClosed'
    case 'draft': return 'Draft'
    case 'red': return 'Red'
    case 'checking': return 'Checking'
    case 'mergeable': return 'Mergeable'
    case 'needs-review': return 'NeedsReview'
    case 'auto': return 'Auto'
    case 'closed': throw new Error('a closed PR has no state; the snapshot holds open PRs only')
  }
}
