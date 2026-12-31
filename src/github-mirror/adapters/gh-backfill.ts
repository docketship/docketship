// #1140: the one GitHub reader behind a backfill. It maps what the picker's reads already return (`fetchGraphAsync`,
// `fetchRepoWork`) into the mirror shapes the core backfiller saves; no new GitHub client and no new query. A
// consumer wires this as the `source` of `createBackfiller`, or as the router's `backfill`.
import { fetchGraphAsync, fetchIssueAsync, fetchMarkerRefsAsync, fetchRunPrsAsync, type FetchResult, ghPort, type IssueRead } from '../../producer/issue-graph/fetch.js'
import { unresolvedMarkerRefs } from '../../producer/issue-graph/marker-refs.js'
import { unresolvedRunPrs } from '../../producer/issue-graph/run-prs.js'
import { errorMessage } from '../../util/errors.js'
import { createRepoProbe } from '../../../packages/hub/src/github-read/github-reads.js'
import type { GitHubPort } from '../../ports/index.js'
import { fetchPushedBranches, fetchRepoWork, type PushedBranch, type RepoWorkHeld } from '../../producer/pr-graph/fetch.js'
import type { MirrorBackfillSource } from '../backfill.js'
import { graphFromMirror, graphIssueToMirror, lowerRefs, lowerRunPrs, openPrToMirror } from './picker.js'

export interface GhBackfillSourceOptions {
  /** The `gh` runner both reads use. Default `ghPort`. */
  gh?: Pick<GitHubPort, 'run'>
  /** The issues read; default `fetchGraphAsync`. A test injects a fake. */
  readGraph?: (repo: string, gh: Pick<GitHubPort, 'run'>) => Promise<FetchResult>
  /** The PR read; default `(repo, gh) => fetchRepoWork(repo, null, gh)`. A test injects a fake. */
  readWork?: (repo: string, gh: Pick<GitHubPort, 'run'>) => Promise<RepoWorkHeld>
  /** docketship#425: the read of a repo's branches beside the PR read, from the repo's default branch; default `fetchPushedBranches`. A test injects a fake. */
  readPushedBranches?: (repo: string, defaultBranch: string | null, gh: Pick<GitHubPort, 'run'>) => Promise<PushedBranch[]>
  /** Where a read left unread says so; default `console.warn`. */
  warn?: (line: string) => void
  /** #2632: the one-issue read of a since read; default `fetchIssueAsync`. A test injects a fake. */
  readIssue?: (repo: string, number: number, gh: Pick<GitHubPort, 'run'>) => Promise<IssueRead>
}

/** A `MirrorBackfillSource` over the reads the picker already makes. `etag` is null: `fetchGraphAsync` carries no etag, so a refreshed mirror always rewrites. */
export function createGhBackfillSource(options: GhBackfillSourceOptions = {}): MirrorBackfillSource {
  const gh = options.gh ?? ghPort
  const readGraph = options.readGraph ?? fetchGraphAsync
  const readWork = options.readWork ?? ((repo: string, port: Pick<GitHubPort, 'run'>) => fetchRepoWork(repo, null, port))
  const readIssue = options.readIssue ?? fetchIssueAsync
  const readPushedBranches = options.readPushedBranches ?? fetchPushedBranches
  const warn = options.warn ?? ((line: string) => console.warn(line))
  const probe = createRepoProbe(gh)
  return {
    async changedIssues(repo, since) {
      const answer = await probe(repo, { etag: null, since })
      return answer.kind === 'changed' ? answer.changed : []
    },
    async issue(repo, number) {
      const read = await readIssue(repo, number, gh)
      return read.kind === 'issue' ? graphIssueToMirror(read.issue) : null
    },
    async markerRefs(repo, issues, defaultBranch) {
      const refs = unresolvedMarkerRefs(graphFromMirror({ repo, defaultBranch, etag: null }, issues))
      const states = await fetchMarkerRefsAsync(repo, refs, gh)
      return states === null ? null : lowerRefs(states)
    },
    async runPrs(repo, issues, defaultBranch) {
      const refs = unresolvedRunPrs(graphFromMirror({ repo, defaultBranch, etag: null }, issues))
      const held = await fetchRunPrsAsync(repo, refs, gh)
      return held === null ? null : lowerRunPrs(held)
    },
    async liveIssueNumbers(repo, closedSince) {
      // Pull requests share the issues endpoint; the filter keeps issue numbers only. A list that fails part way answers null, never a short list that would read as deletions.
      const list = async (query: string): Promise<number[]> => {
        const out = (await gh.run(['api', '--paginate', `repos/${repo}/issues?${query}&per_page=100`, '--jq', '.[] | select(.pull_request == null) | .number'], { repo })).stdout
        return out.split('\n').filter((line) => line.trim() !== '').map(Number)
      }
      try {
        const numbers = [...(await list('state=open')), ...(await list(`state=closed&since=${encodeURIComponent(closedSince)}`))]
        return numbers.some(Number.isNaN) ? null : new Set(numbers)
      } catch (err) {
        console.warn(`live issue numbers for ${repo} left unread: ${errorMessage(err)}`)
        return null
      }
    },
    async issues(repo) {
      const { graph } = await readGraph(repo, gh)
      return { issues: graph.issues.map(graphIssueToMirror), etag: null, defaultBranch: graph.defaultBranch, ...(graph.markerRefs === undefined ? {} : { markerRefs: lowerRefs(graph.markerRefs) }), ...(graph.runPrs === undefined ? {} : { runPrs: lowerRunPrs(graph.runPrs) }) }
    },
    async prs(repo) {
      const { work } = await readWork(repo, gh)
      return work.prs.map(openPrToMirror)
    },
    async work(repo) {
      const { work } = await readWork(repo, gh)
      // docketship#425: a failed branch read leaves the held branches in the meta (the backfill writes only what it read) and says so; it never fails the PR read.
      const pushedBranches = await readPushedBranches(repo, work.defaultBranch, gh).catch((err: unknown) => {
        warn(`pushed branches for ${repo} left unread: ${errorMessage(err)}`)
        return undefined
      })
      return { prs: work.prs.map(openPrToMirror), branches: work.branches, ...(pushedBranches === undefined ? {} : { pushedBranches }) }
    },
  }
}
