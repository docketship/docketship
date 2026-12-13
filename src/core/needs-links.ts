import type { AttentionRow } from './attention.js'

// docketship#56: a PR card and the card of the story it closes name each other and sit next to each other in the review queue.

/** The `story:` keys (lower case) a PR row closes, from its `closes` refs (`owner/repo#n`, with or without a `story:` prefix); empty for any other row. */
function closedStoryKeys(row: AttentionRow): string[] {
  if (row.kind !== 'pr') return []
  return (row.closes ?? []).map((c) => `story:${(typeof c === 'string' ? c : c.ref).replace(/^story:/i, '')}`.toLowerCase())
}

const isFix = (row: AttentionRow): boolean => row.presentation.need === 'fix'

/**
 * Moves each PR card to sit directly after the card of the first story it closes, when both are in `sorted`. PR cards of one story keep their own order.
 * A `fix` card (automation's, listed last) stays where it is and so does a card whose story has no card in the queue.
 */
export function withPrsAfterStories<T extends { row: AttentionRow }>(sorted: readonly T[]): T[] {
  const stories = new Map<string, T>()
  for (const item of sorted) if (item.row.kind !== 'pr' && item.row.key !== undefined && !isFix(item.row)) stories.set(item.row.key.toLowerCase(), item)
  const after = new Map<T, T[]>()
  const moved = new Set<T>()
  for (const item of sorted) {
    if (isFix(item.row)) continue
    const story = closedStoryKeys(item.row).flatMap((key) => stories.get(key) ?? [])[0]
    if (story === undefined) continue
    after.set(story, [...(after.get(story) ?? []), item])
    moved.add(item)
  }
  return sorted.filter((item) => !moved.has(item)).flatMap((item) => [item, ...(after.get(item) ?? [])])
}

/** The cards `row` is linked to among `rows`: the story cards a PR card closes, or the PR cards that close a story card. Other rows return nothing. */
export function linkedRows<T extends AttentionRow>(row: AttentionRow, rows: readonly T[]): T[] {
  if (row.kind === 'pr') {
    const keys = new Set(closedStoryKeys(row))
    return rows.filter((r) => r.kind !== 'pr' && r.key !== undefined && keys.has(r.key.toLowerCase()))
  }
  const key = row.key?.toLowerCase()
  return key === undefined ? [] : rows.filter((r) => closedStoryKeys(r).includes(key))
}
