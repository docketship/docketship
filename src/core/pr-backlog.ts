// docketship#3833: a repo with more open story PRs than its `autostart.pr_backlog_max` starts no new story until the backlog drains. Pure.
import type { PrSnapshot } from './model.js'

/** The open story PRs per repo (lowercase `owner/repo`): the PRs that close at least one story. */
export function storyPrCounts(prs: readonly Pick<PrSnapshot, 'repo' | 'closes'>[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const pr of prs) if (pr.closes.length > 0) counts.set(pr.repo.toLowerCase(), (counts.get(pr.repo.toLowerCase()) ?? 0) + 1)
  return counts
}

/** True when `openStoryPrs` is over the limit. No limit set: never. */
export function backlogHeld(prBacklogMax: number | undefined, openStoryPrs: number): boolean {
  return prBacklogMax !== undefined && openStoryPrs > prBacklogMax
}

/** PR #4123: the open story PRs and the cap while `backlogHeld`, for a note that says why a repo starts nothing; null when not held or the count is unknown. */
export function backlogOf(prBacklogMax: number | undefined, openStoryPrs: number | undefined): { open: number; max: number } | null {
  return prBacklogMax === undefined || openStoryPrs === undefined || !backlogHeld(prBacklogMax, openStoryPrs) ? null : { open: openStoryPrs, max: prBacklogMax }
}
