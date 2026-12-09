// The merge path reads a PR's checks through `gh api graphql` (merge-pr.ts). A fake `gh` answers that call from a rollup array shaped
// like the old `gh pr view --json statusCheckRollup` items, so a test states the checks once.

/** True when `args` is the merge path's check read. */
export const isMergeChecksRead = (args: readonly string[]): boolean => args[0] === 'api' && args[1] === 'graphql' && args.some((a) => a.includes('CheckRun{name status conclusion startedAt completedAt}'))

/** The GraphQL answer for a head commit `oid` whose contexts are `rollup`, all on one page. */
export function mergeChecksResponse(oid: string, rollup: unknown[]): string {
  return JSON.stringify({
    data: { repository: { pullRequest: { commits: { nodes: [{ commit: { oid, statusCheckRollup: { contexts: { nodes: rollup, pageInfo: { hasNextPage: false, endCursor: null } } } } }] } } } },
  })
}
