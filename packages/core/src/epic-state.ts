// epicState: an epic's disposition and stale annotation from the ordered rows. Pure: no I/O, no clock read; `now` is an argument.
import type { Annotations, Disposition } from '../../../src/core/model.ts'
import { EPIC_ROWS, type EpicFactsInput, type EpicRow, type EpicStateName } from './epic-rows.ts'

export interface EpicEvaluation {
  /** The row that decided: the override row when it fired, else the first matching base row. */
  row: EpicRow;
  disposition: Disposition;
  /** Set when the epic is Ready, Blocked or Answer and its progress clock is older than `epicStaleAfterMs`. */
  stale: Annotations['stale'];
}

/** Ruling 6: the newest of the children's `closedAt`, the merged PRs' `mergedAt`, the marker's `confirmedAt` and the epic's `createdAt`, so the clock never moves before `createdAt`. */
export function epicProgressAt({ issue, progress }: EpicFactsInput): string {
  const stamps = [issue.createdAt, ...progress.childClosedAt, ...progress.prMergedAt, ...(issue.marker?.confirmedAt != null ? [issue.marker.confirmedAt] : [])]
  let newest: string | null = null
  for (const stamp of stamps) {
    if (Number.isNaN(Date.parse(stamp))) continue
    if (newest === null || Date.parse(stamp) > Date.parse(newest)) newest = stamp
  }
  return newest ?? issue.createdAt
}

/** Walks the base rows in order and keeps the first match, runs the override row on that result, then reads the stale clock. Throws for a story. */
export function evaluateEpic(facts: EpicFactsInput, now: Date): EpicEvaluation {
  if (facts.issue.kind !== 'epic') throw new Error('epicState decides epics only; a story has its own machine')
  let decided: { row: EpicRow; disposition: Disposition } | undefined
  for (const row of EPIC_ROWS) {
    if (row.phase !== 'base') continue
    const hit = row.when(facts, now)
    if (hit !== null) {
      decided = { row, disposition: hit }
      break
    }
  }
  if (decided === undefined) throw new Error('no epic row matched; the last base row always matches')
  for (const row of EPIC_ROWS) {
    if (row.phase !== 'override') continue
    const hit = row.when(facts, now, decided.disposition)
    if (hit !== null) decided = { row, disposition: hit }
  }
  const d = decided.disposition
  const applies = d.kind === 'ready' || d.kind === 'blocked' || (d.kind === 'needs-owner' && d.need === 'answer')
  const since = epicProgressAt(facts)
  const stale = applies && now.getTime() - Date.parse(since) > facts.policy.epicStaleAfterMs ? { since } : null
  return { row: decided.row, disposition: d, stale }
}

/** Equals `epicFacts(...).disposition` when `doneClaim` is absent. `stale` equals `epicFacts(...).annotations.stale` when no merged PR or marker `confirmedAt` is newer than the newest child close. */
export const epicState = (facts: EpicFactsInput, now: Date): { disposition: Disposition; stale: Annotations['stale'] } => {
  const { disposition, stale } = evaluateEpic(facts, now)
  return { disposition, stale }
}

/** The state name for an epic disposition. The story-only needs have no epic state, and an epic is never held externally. */
export function epicStateName(d: Disposition): EpicStateName {
  switch (d.kind) {
    case 'closed': return d.reviewItems.length > 0 ? 'ClosedItems' : d.how === 'dropped' ? 'ClosedDropped' : 'ClosedDone'
    case 'deferred': return 'Deferred'
    case 'held':
      if (d.why.code === 'on-hold-label') return 'HeldOnHold'
      if (d.why.code === 'marker') return 'HeldMarker'
      if (d.why.code === 'data') return 'HeldData'
      throw new Error(`hold ${d.why.code} is story-only and has no epic state`)
    case 'blocked': return 'Blocked'
    case 'ready': return 'Ready'
    case 'in-review': throw new Error('in-review is story-only and has no epic state')
    case 'needs-owner':
      switch (d.need) {
        case 'activate': return 'Proposed'
        case 'verify': return 'Verify'
        case 'answer': return 'Answer'
        case 'done-claimed': return 'DoneClaimed'
        default: throw new Error(`need ${d.need} is story-only and has no epic state`)
      }
  }
}
