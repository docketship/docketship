import type { AttentionRow } from '../../core/attention.js'
import { firstSentence } from '../needs-helpers.js'

// docketship#53: where a Needs You card belongs: its repo, epic, story and PR, the epic's goal and the story's reason. Pure; no React.

export type ContextRead = Pick<AttentionRow, 'threadUrl' | 'about' | 'goal' | 'epic' | 'url' | 'title'>

type EpicRef = { key: string; title: string; url: string }

/** What the card prints about where it belongs. */
export interface CardContext {
  /** `owner/repo#N` of the story the card belongs to; null for an epic card or a card with no story. */
  storyRef: string | null
  storyUrl: string | null
  /** The epic; null when the card has none; undefined while a PR card's story row is still to be read. */
  epic: EpicRef | null | undefined
  /** The first sentence of the story's `about`; empty when it has none. */
  reason: string
}

const refOf = (entry: string | { ref: string }): string => (typeof entry === 'string' ? entry : entry.ref)
const numberOf = (key: string | undefined): string | undefined => /#(\d+)$/.exec(key ?? '')?.[1]

/** The `owner/repo#N` of the story a card belongs to: the story row itself; for a PR, the first issue it closes, else the first it names with "refs #N"; null for any other row. */
export function storyRefOf(row: AttentionRow): string | null {
  if (row.kind === 'story') { const num = numberOf(row.key); return num === undefined ? null : `${row.repo}#${num}` }
  if (row.kind !== 'pr') return null
  const named = (row.closes ?? []).map(refOf)[0] ?? row.refs?.[0]
  if (named === undefined) return null
  return named.startsWith('#') ? `${row.repo}${named}` : named
}

/** The key of the story row an `owner/repo#N` ref names. */
export const storyKeyOf = (ref: string): string => `story:${ref}`

/** The card's epic and story reason. A story card reads both from its own row, an epic card is its own epic, and a PR card reads them from the row of the story it names (`story`: null when the hub has no such row, undefined until it is read). */
export function contextOf(row: AttentionRow, story: ContextRead | null | undefined): CardContext {
  const ref = storyRefOf(row)
  if (row.kind === 'epic') return { storyRef: null, storyUrl: null, epic: { key: row.key ?? '', title: row.title ?? '', url: row.url ?? '' }, reason: '' }
  const source: ContextRead | null | undefined = row.kind === 'story' ? row : story
  const issueUrl = ref === null ? null : `https://github.com/${ref.replace('#', '/issues/')}`
  return {
    storyRef: ref,
    storyUrl: row.kind === 'story' ? (row.url ?? issueUrl) : issueUrl,
    epic: source === undefined ? undefined : source?.epic ?? null,
    reason: firstSentence((source?.about ?? '').trim()),
  }
}

/** docketship#185: the epic's goal: the epic row's `goal` when set, else its title without the `EPIC:` prefix; empty until that row is read. The epic's `about` is never read. */
export function goalOf(epic: Pick<AttentionRow, 'goal' | 'title'> | null | undefined): string {
  const goal = (epic?.goal ?? '').trim()
  return goal !== '' ? goal : (epic?.title ?? '').replace(/^\s*EPIC:\s*/i, '').trim()
}
