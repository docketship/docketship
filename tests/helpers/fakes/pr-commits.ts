// docketship#4094: the sync reads each PR's commit authors in one extra single-PR GraphQL query (`PR_COMMITS_QUERY`). A fake `gh` that scripts the PR-list
// pages in call order answers that query here, so it neither consumes a scripted page nor counts as a page read.
import { PR_COMMITS_QUERY } from '../../../src/producer/pr-graph/query.js'

/** True when `args` is `gh api graphql` with the commit-authors query. */
export const isCommitsRead = (args: readonly string[]): boolean => args[1] === 'graphql' && args.includes(`query=${PR_COMMITS_QUERY}`)

/** The query's answer for a PR with no commits. */
export const NO_COMMITS_ANSWER = JSON.stringify({ data: { repository: { pullRequest: { commits: { totalCount: 0, nodes: [] } } } } })
