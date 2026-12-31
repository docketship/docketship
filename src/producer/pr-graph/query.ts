// INBOX-1 (#20): reqts/pr-graph-fetch.md. One query per repo: open PRs with closing references and check rollups, plus the develop and main heads.
// #206: the same PR fields in a query for one PR, so a delivery that names a PR re-reads that PR alone.

const HEAD = 'target { ... on Commit { oid statusCheckRollup { state } } }';

/** The fields of one PR that both queries read. */
const PR_FIELDS = `number title url isDraft mergeable isInMergeQueue baseRefName headRefName headRefOid createdAt body reviewDecision lastEditedAt editor{login __typename}
        author{login __typename}
        reviewRequests(first:20){nodes{requestedReviewer{... on User{login}}}}
        timelineItems(last:20,itemTypes:[REVIEW_REQUESTED_EVENT,READY_FOR_REVIEW_EVENT]){nodes{__typename ... on ReviewRequestedEvent{createdAt requestedReviewer{... on User{login}}} ... on ReadyForReviewEvent{createdAt}}}
        files(first:100){totalCount pageInfo{hasNextPage endCursor} nodes{path changeType additions deletions}}
        labels(first:20){nodes{name}}
        closingIssuesReferences(first:20){nodes{number repository{nameWithOwner}}}
        commits(last:1){nodes{commit{committedDate statusCheckRollup{state contexts(first:100){pageInfo{hasNextPage endCursor} nodes{__typename ... on CheckRun{name conclusion startedAt completedAt} ... on StatusContext{context state description createdAt}}}}}}}
        comments(last:20){nodes{body}}`;

/** #825: the page size is the `$first` variable (`PR_PAGE_SIZE` to start). With `first:50` the query costs 4 points by GitHub's cost formula (`tests/fixtures/recordings/pr-query-cost.json`); the `reviewRequests` connection of TEAM-2 (#43) took it from 2, the `comments` connection of TEAM-5 (#672) left it at 3, and the failing-check contexts of #1091 took it to 4; the StatusContext `createdAt` of #1459 is one more field of those contexts. */
export const PR_GRAPH_QUERY = `query($owner:String!,$name:String!,$first:Int!,$after:String){
  repository(owner:$owner,name:$name){
    defaultBranchRef{name}
    develop:ref(qualifiedName:"refs/heads/develop"){${HEAD}}
    main:ref(qualifiedName:"refs/heads/main"){${HEAD}}
    pullRequests(states:OPEN,first:$first,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}){
      pageInfo{hasNextPage endCursor}
      nodes{${PR_FIELDS}}
    }
  }
}`;

/** #1383: the next 100 check contexts of one PR's head rollup, after the cursor the PR-list query's `contexts` page ended on. Read only for a FAILURE rollup that shows no running context on its first page. */
export const PR_CONTEXTS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{__typename ... on CheckRun{name conclusion startedAt completedAt} ... on StatusContext{context state description createdAt}}}}}}}}
    }
  }
}`;

/** docketship#4334: the next 100 changed files of one PR after the cursor the PR-list query's `files` page ended on. Read only for a PR whose first page reports another. */
export const PR_FILES_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      files(first:100,after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{path changeType additions deletions}}
    }
  }
}`;

/** #206: one PR by number, open or not; `state` says whether it still belongs in the open set. Costs 1 point. */
export const PR_ONE_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      state
      ${PR_FIELDS}
    }
  }
}`;

/** The most PRs one batched read asks for. GitHub charges one point per 100 connection requests; a PR has about 7, so 15 PRs stay near 1 point. */
export const PRS_BATCH = 15;

/** One query for several PRs by number (`p0`, `p1`, ...), open or not, so a poll of every red PR of a repo costs about one call. */
export function prsQuery(count: number): string {
  const vars = Array.from({ length: count }, (_, i) => `,$n${i}:Int!`).join('');
  const aliases = Array.from({ length: count }, (_, i) => `p${i}:pullRequest(number:$n${i}){
      state
      ${PR_FIELDS}
    }`).join('\n    ');
  return `query($owner:String!,$name:String!${vars}){
  repository(owner:$owner,name:$name){
    ${aliases}
  }
}`;
}

/**
 * docketship#4094: the author logins of one PR's first 100 commits. `authors` lists the commit's author and each `Co-Authored-By` account, so an agent
 * commit lists the agent beside the human it ran for. Costs 2 points for one PR; the PR-list query leaves it out because 50 PRs of it cost about 50.
 */
export const PR_COMMITS_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      commits(first:100){totalCount nodes{commit{parents{totalCount} authors(first:10){nodes{user{login}}}}}}
    }
  }
}`;

/**
 * docketship#425: every branch of a repo with the commits it holds that the default branch (`$base`) lacks, its last commit's author and time, and whether an open or merged PR names it as head.
 * `compare(headRef:$base)` runs on each branch as the base, so its `behindBy` counts the branch's own commits. One query per repo costs 1 point for 100 branches
 * (`tests/fixtures/recordings/pr-query-cost.json`): the `refs` connection is one request and `associatedPullRequests(first:1)` adds 100 node requests.
 */
export const PUSHED_BRANCHES_QUERY = `query($owner:String!,$name:String!,$first:Int!,$base:String!,$after:String){
  repository(owner:$owner,name:$name){
    refs(refPrefix:"refs/heads/",first:$first,after:$after,orderBy:{field:TAG_COMMIT_DATE,direction:DESC}){
      pageInfo{hasNextPage endCursor}
      nodes{name compare(headRef:$base){behindBy} associatedPullRequests(first:1,states:[OPEN,MERGED]){totalCount} target{... on Commit{oid committedDate author{name user{login}}}}}
    }
  }
}`;

/** docketship#431: the one branch a push delivery names, read with the node shape of `PUSHED_BRANCHES_QUERY` (`ref` is null when GitHub no longer lists the branch). */
export const PUSHED_BRANCH_QUERY = `query($owner:String!,$name:String!,$ref:String!,$base:String!){
  repository(owner:$owner,name:$name){
    ref(qualifiedName:$ref){name compare(headRef:$base){behindBy} associatedPullRequests(first:1,states:[OPEN,MERGED]){totalCount} target{... on Commit{oid committedDate author{name user{login}}}}}
  }
}`;
