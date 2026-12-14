import type { Decision, RowState } from './model.js'
import { dedupeNeeds } from './needs-dedupe.js'

// The home's attention line: the rows of the hub's `needs-you` section, counted per repo by the need each row carries (`presentation.need`).

export interface AttentionRow {
  repo: string
  presentation: { need?: string | null; label?: string | null; primary?: string | null; actions?: Array<{ op: string; confirm?: string; disabled?: string }>; decision?: Decision; cleared?: { kind: string; ref: string; text: string }; /** docketship#58: see `Presentation.staleFault`. */ staleFault?: { id: string; fixedAt: string } }
  /** The row's state, for building the decision on a hub that does not send one yet. */
  state?: RowState
  /** The row's own fields the Needs you card shows (the owner, 2026-11-11); the hub's rows carry them. */
  key?: string
  kind?: string
  title?: string
  url?: string | null
  threadUrl?: string | null
  updatedAt?: string
  filedAt?: string
  /** docketship#4067: when the hub last read GitHub for this card's issue or PR (ISO). */
  checkedAt?: string
  closes?: Array<string | { ref: string }>
  /** docketship#53: the opening paragraph of a story's or epic's issue body; the card prints its first sentence as the story's reason or the epic's goal. */
  about?: string | null
  /** docketship#185: the outcome an epic's issue body states (an `Outcome:` line or a `## Goal` section); null when it states none. The card's EPIC GOAL line reads it. */
  goal?: string | null
  /** docketship#53: the epic a story belongs to; null: the story has none. */
  epic?: { key: string; title: string; url: string } | null
  /** docketship#53: `owner/repo#N` of each issue a PR body names with "refs #N", on a PR row whose `closes` is empty. */
  refs?: string[]
  /** Keys of the rows folded into this card (`dedupeNeeds`): the same question, or the same repo's budget parks. */
  also?: string[]
}

/** The rows that wait on the owner himself: `fix` rows are automation's and stay out (the owner, 2026-11-11). Answer first, then approve, review, verify and close; oldest first within a need. */
const OWNER_ORDER = ['answer', 'approve', 'review', 'verify', 'close'] as const

export function ownerQueue(rows: readonly AttentionRow[]): AttentionRow[] {
  const rank = (row: AttentionRow): number => { const i = OWNER_ORDER.indexOf((row.presentation.need ?? '') as (typeof OWNER_ORDER)[number]); return i < 0 ? OWNER_ORDER.length : i }
  return dedupeNeeds(rows).filter((row) => row.presentation.need !== 'fix').sort((a, b) => rank(a) - rank(b) || (a.updatedAt ?? '').localeCompare(b.updatedAt ?? ''))
}

/** docketship#3699: the one needs-you count. The home header, the home Needs you card (summary and link) and /needs all read it: the owner's queue, one card per question, `fix` rows left out. */
export function needsYouTotal(rows: readonly AttentionRow[]): number {
  return ownerQueue(rows).length
}

const NBSP = '\u00a0'

/** `5 need you`, or `Nothing needs you` at zero; a no-break space joins the number to its noun. */
export function needsYouLabel(total: number): string {
  return total === 0 ? 'Nothing needs you' : `${total}${NBSP}${total === 1 ? 'needs' : 'need'} you`
}
