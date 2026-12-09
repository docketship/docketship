// docketship#1607: how many other open PRs of a repo touch the same files as one PR. Pure: the merge lane reads it, and the conflict-Fix hold (#1606) reads the same count.

import type { PrSnapshot } from './model.js'

/** True when the two PRs target one base branch of one repo and list at least one changed file in common. */
function sharesFiles(a: PrSnapshot, b: PrSnapshot): boolean {
  if (a.key === b.key || a.repo !== b.repo || a.baseRef !== b.baseRef) return false
  const files = new Set(a.files)
  return b.files.some((file) => files.has(file))
}

/** The number of PRs in `open`, other than `pr` itself, that share a changed file with `pr` on the same repo and base branch. */
export function overlapCount(pr: PrSnapshot, open: readonly PrSnapshot[]): number {
  return open.filter((other) => sharesFiles(pr, other)).length
}
