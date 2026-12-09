import { KINDS, type Category, type Kind, type Tier } from './types.js'

/**
 * docketship#5100: the table row a pick reads. `daily` splits by kind; menial and deep run one row each, so a kind never
 * adds a lookup that changes nothing.
 */
export function categoryOf(tier: Tier, kind: Kind): Category {
  if (tier !== 'daily') return tier
  return kind === 'general' ? 'daily-general' : 'daily-coding'
}

/** The tier a row belongs to, for the follow-up ceiling and the retry escalation. */
export function tierOfCategory(category: Category): Tier {
  return category === 'daily-coding' || category === 'daily-general' ? 'daily' : category
}

const KIND_LABEL = /^kind:\s*(coding|general)$/i

/**
 * docketship#5100: a `kind:general` or `kind:coding` label on the issue wins; else the repo's `modelSelect.kinds` entry
 * (matched without case, since registry paths are not normalized); else `coding`. The labels come from `fetchIssueAsync`,
 * so the pick adds no read.
 */
export function kindOf(input: { repo: string; labels?: readonly string[]; kinds?: Record<string, Kind> }): Kind {
  for (const label of input.labels ?? []) {
    const match = KIND_LABEL.exec(label.trim())
    if (match === null) continue
    const labelled = KINDS.find((kind) => kind === match[1]?.toLowerCase())
    if (labelled !== undefined) return labelled
  }
  const repo = input.repo.toLowerCase()
  for (const [key, kind] of Object.entries(input.kinds ?? {})) {
    if (key.toLowerCase() === repo) return kind
  }
  return 'coding'
}
