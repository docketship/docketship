// The PR a thread's `WAITING ON CHECKS` ending waits on. The hub's stale-checks recovery (`packages/hub/src/stale-checks-recovery.ts`) reads it here. Pure.
import type { PrSnapshot, Row } from './model.js'

/**
 * The open PRs the ending's wait may mean. An ending that names a PR matches that PR; one that names the row's own story, or no PR, matches the PRs that close the row's story.
 * A `pr:` row with no PR named matches its own PR, since no PR closes a `pr:` key (docketship overnight review of 2026-11-20, change 2).
 */
export function prsOfChecksWait(row: Pick<Row, 'key' | 'repo'>, ref: { repo: string; number: number } | null, prs: readonly PrSnapshot[]): PrSnapshot[] {
  const repo = (ref?.repo || row.repo).toLowerCase()
  const direct = ref === null ? [] : prs.filter((p) => p.repo.toLowerCase() === repo && p.number === ref.number)
  const namesStory = ref !== null && direct.length === 0 && row.key.toLowerCase() === `story:${repo}#${ref.number}`
  if (ref !== null && !namesStory) return direct
  return row.key.startsWith('pr:') ? prs.filter((p) => p.key === row.key) : prs.filter((p) => p.closes.includes(row.key))
}
