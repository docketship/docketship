// Story #4274: `docketship story edges <owner/repo>` lists each open `blocked_by` link and says whether its two stories share a
// path: one both bodies cite, one that a PR of each changes, or one that a PR of one changes and the other's body cites. It counts; it removes no link and refuses none.
import { z } from 'zod'
import { citedRepoPaths } from '../../core/issue-body.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'
import { isOwnPr, touches } from '../../github-writes/story-pr.js'

const USAGE = 'usage: docketship story edges <owner/repo>\n'

const TIMELINE_FIELDS = 'pageInfo{hasNextPage endCursor} nodes{... on CrossReferencedEvent{source{... on PullRequest{number state headRefName body repository{nameWithOwner}}}}}'

const QUERY = `query($owner:String!,$name:String!,$endCursor:String){repository(owner:$owner,name:$name){
  issues(states:OPEN,first:50,after:$endCursor){nodes{number body
    blockedBy(first:50){totalCount nodes{number state repository{nameWithOwner}}}
    timelineItems(first:100,itemTypes:[CROSS_REFERENCED_EVENT]){${TIMELINE_FIELDS}}
  } pageInfo{hasNextPage endCursor}}}}`

/** One story's cross-references past the first 100, a page per request. */
const TIMELINE_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String!){repository(owner:$owner,name:$name){
  issue(number:$number){timelineItems(first:100,after:$after,itemTypes:[CROSS_REFERENCED_EVENT]){${TIMELINE_FIELDS}}}}}`

/** An issue source matches no PullRequest fragment, so GitHub answers it as `{}`: every field is optional. */
const SourceSchema = z.object({ number: z.number().int(), state: z.string(), headRefName: z.string(), body: z.string().nullable(), repository: z.object({ nameWithOwner: z.string() }) }).partial()
const TimelineSchema = z.object({ pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }), nodes: z.array(z.object({ source: SourceSchema.nullish() })) })
const IssueSchema = z.object({
  number: z.number().int(),
  body: z.string().nullable(),
  blockedBy: z.object({ totalCount: z.number(), nodes: z.array(z.object({ number: z.number().int(), state: z.string(), repository: z.object({ nameWithOwner: z.string() }) })) }),
  timelineItems: TimelineSchema,
})
const TimelinePageSchema = z.object({ data: z.object({ repository: z.object({ issue: z.object({ timelineItems: TimelineSchema }) }) }) })
const PageSchema = z.object({
  data: z.object({ repository: z.object({ issues: z.object({ nodes: z.array(IssueSchema), pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }) }) }) }),
})
type Issue = z.infer<typeof IssueSchema>
type Source = NonNullable<z.infer<typeof SourceSchema>>

/** Every PR source among the story's cross-references: the first page the issues query read, then each later page. */
function crossReferences(repo: string, issue: Issue): Source[] {
  const [owner, name] = repo.split('/')
  const sources: Source[] = []
  let page: z.infer<typeof TimelineSchema> = issue.timelineItems
  for (;;) {
    for (const { source } of page.nodes) if (source != null) sources.push(source)
    if (!page.pageInfo.hasNextPage || page.pageInfo.endCursor === null) return sources
    const args = ['api', 'graphql', '-f', `query=${TIMELINE_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${issue.number}`, '-f', `after=${page.pageInfo.endCursor}`]
    page = TimelinePageSchema.parse(JSON.parse(ghPort.runSync(args, { repo }).stdout)).data.repository.issue.timelineItems
  }
}

function openIssues(repo: string): Map<number, Issue> {
  const [owner, name] = repo.split('/')
  const issues = new Map<number, Issue>()
  let cursor: string | null = null
  do {
    const args: string[] = ['api', 'graphql', '-f', `query=${QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, ...(cursor === null ? [] : ['-f', `endCursor=${cursor}`])]
    const page: z.infer<typeof PageSchema>['data']['repository']['issues'] = PageSchema.parse(JSON.parse(ghPort.runSync(args, { repo }).stdout)).data.repository.issues
    for (const issue of page.nodes) issues.set(issue.number, issue)
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null
  } while (cursor !== null)
  return issues
}

const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** The story's own open and merged PRs in `repo`, from the PRs that cross-reference it. A closed unmerged PR changed nothing. */
function ownPrNumbers(repo: string, issue: Issue): number[] {
  const found = new Set<number>()
  for (const source of crossReferences(repo, issue)) {
    if (source.number === undefined || source.headRefName === undefined || source.state === 'CLOSED') continue
    if (!sameRepo(repo, source.repository?.nameWithOwner ?? '')) continue
    if (isOwnPr({ headRefName: source.headRefName, body: source.body ?? null }, issue.number)) found.add(source.number)
  }
  return [...found].sort((a, b) => a - b)
}

/** `docketship story edges`. */
export function storyEdgesMain(argv: string[]): number {
  const [repo, ...extra] = argv
  if (repo === undefined || !/^[^/\s]+\/[^/\s]+$/.test(repo) || extra.length > 0) {
    process.stderr.write(USAGE)
    return 2
  }
  const issues = openIssues(repo)

  const filesByPr = new Map<number, string[]>()
  const prFiles = (pr: number): string[] => {
    let files = filesByPr.get(pr)
    if (files === undefined) {
      // REST pages every file; `gh pr list --json files` stops at 100, which would read a large PR as sharing nothing.
      files = ghPort.runSync(['api', `repos/${repo}/pulls/${pr}/files?per_page=100`, '--paginate', '--jq', '.[] | .filename, .previous_filename // empty'], { repo }).stdout.split('\n').filter((f) => f !== '')
      filesByPr.set(pr, files)
    }
    return files
  }
  /** Each file the story's own PRs change, with the first PR that changes it. */
  const changedByIssue = new Map<number, Map<string, number>>()
  const changedBy = (issue: Issue): Map<string, number> => {
    let changed = changedByIssue.get(issue.number)
    if (changed === undefined) {
      changed = new Map<string, number>()
      // Memoised: a story that blocks or is blocked by many links pages its cross-references once.
      for (const pr of ownPrNumbers(repo, issue)) for (const file of prFiles(pr)) if (!changed.has(file)) changed.set(file, pr)
      changedByIssue.set(issue.number, changed)
    }
    return changed
  }

  const shared = (blocked: Issue, blocker: Issue): string | null => {
    const theirs = citedRepoPaths(blocker.body ?? '')
    for (const mine of citedRepoPaths(blocked.body ?? '')) {
      for (const other of theirs) {
        // The longer path is the file when one side cites its directory.
        if (touches(mine, other) || touches(other, mine)) return `${mine.length >= other.length ? mine : other} (both cite it)`
      }
    }
    const mine = changedBy(blocked)
    const theirsChanged = changedBy(blocker)
    for (const [file, blockerPr] of theirsChanged) {
      const pr = mine.get(file)
      if (pr !== undefined) return `${file} (PR #${blockerPr} and PR #${pr} change it)`
    }
    // A PR of one story that changes a file the other story cites: neither pair above compares a PR file with a cited path.
    const crossed = (changed: Map<string, number>, changer: Issue, citer: Issue): string | null => {
      const cited = citedRepoPaths(citer.body ?? '')
      for (const [file, pr] of changed) {
        if (cited.some((c) => touches(file, c))) return `${file} (PR #${pr} of #${changer.number} changes it; #${citer.number} cites it)`
      }
      return null
    }
    return crossed(theirsChanged, blocker, blocked) ?? crossed(mine, blocked, blocker)
  }

  const lines: string[] = []
  let unshared = 0
  for (const blocked of [...issues.values()].sort((a, b) => a.number - b.number)) {
    if (blocked.blockedBy.totalCount > blocked.blockedBy.nodes.length) process.stderr.write(`#${blocked.number} has ${blocked.blockedBy.totalCount} blockers; only ${blocked.blockedBy.nodes.length} were read\n`)
    for (const link of [...blocked.blockedBy.nodes].sort((a, b) => a.number - b.number)) {
      if (link.state !== 'OPEN') continue
      if (!sameRepo(repo, link.repository.nameWithOwner)) {
        // Two repos hold no common file, whatever their paths are called.
        lines.push(`#${blocked.number} blocked by ${link.repository.nameWithOwner}#${link.number}: no shared path (blocker in another repo)`)
        unshared += 1
        continue
      }
      const blocker = issues.get(link.number)
      if (blocker === undefined) {
        process.stderr.write(`#${blocked.number} blocked by #${link.number}: left out, #${link.number} was not among the open issues read\n`)
        continue
      }
      const path = shared(blocked, blocker)
      if (path === null) unshared += 1
      lines.push(`#${blocked.number} blocked by #${blocker.number}: ${path === null ? 'no shared path' : `shares ${path}`}`)
    }
  }

  process.stdout.write(`${[...lines, `${lines.length} links, ${unshared} share no path`].join('\n')}\n`)
  return 0
}
