import type { GitHubPort } from '../../../../src/ports/index.js'
import { z } from 'zod'
import { checkRunFinished, collapseContexts } from '../../../../src/core/checks.js'

export type PrStateRead = 'OPEN' | 'MERGED' | 'CLOSED'

/** One `gh pr view` of a PR's state, run with the App token of the PR's repo when an installation covers it (#915). */
export async function readPrState(gh: Pick<GitHubPort, 'run'>, pr: { repo: string; number: number }): Promise<PrStateRead> {
  const out = ((await gh.run(['pr', 'view', String(pr.number), '--repo', pr.repo, '--json', 'state', '--jq', '.state'], { repo: pr.repo })).stdout).trim()
  if (out === 'OPEN' || out === 'MERGED' || out === 'CLOSED') return out
  throw new Error(`gh pr view printed "${out.slice(0, 40)}"`)
}

/** docketship#4067: the state of one card's issue or PR on GitHub, as the card's check reads it. `merged` is a PR GitHub merged; a PR closed unmerged and a closed issue read `closed`. */
export async function readSubjectState(gh: Pick<GitHubPort, 'run'>, kind: 'story' | 'epic' | 'pr', repo: string, number: number): Promise<'open' | 'closed' | 'merged'> {
  if (kind === 'pr') {
    const state = await readPrState(gh, { repo, number })
    return state === 'OPEN' ? 'open' : state === 'MERGED' ? 'merged' : 'closed'
  }
  const out = (await gh.run(['issue', 'view', String(number), '--repo', repo, '--json', 'state', '--jq', '.state'], { repo })).stdout.trim()
  if (out === 'OPEN' || out === 'CLOSED') return out === 'OPEN' ? 'open' : 'closed'
  throw new Error(`gh issue view printed "${out.slice(0, 40)}"`)
}

/** docketship#5286: the state of a `#N` ref, which may name an issue or a PR; GitHub's issues endpoint answers both. */
export async function readRefState(gh: Pick<GitHubPort, 'run'>, ref: { repo: string; number: number }): Promise<'open' | 'closed'> {
  const out = (await gh.run(['api', `repos/${ref.repo}/issues/${ref.number}`, '--jq', '.state'], { repo: ref.repo })).stdout.trim()
  if (out === 'open' || out === 'closed') return out
  throw new Error(`gh api printed "${out.slice(0, 40)}"`)
}

const relatedQuery = (node: string, list: string): string => `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){${node}(number:$number){${list}{pageInfo{hasNextPage} nodes{number repository{nameWithOwner}}}}}}`
const RelatedList = z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }), nodes: z.array(z.object({ number: z.number().int().positive(), repository: z.object({ nameWithOwner: z.string().min(1) }) })) })

/** docketship#5286: every PR that closes an issue, closed ones included, or every issue a PR closes (as `story:` keys). A missing node or a list longer than one page throws. */
export async function readRelatedSubjects(gh: Pick<GitHubPort, 'run'>, kind: 'story' | 'epic' | 'pr', repo: string, number: number): Promise<Array<`story:${string}` | `pr:${string}`>> {
  const [owner, name, extra] = repo.split('/')
  if (!owner || !name || extra !== undefined) throw new Error(`invalid repository ${repo}`)
  const [node, list, as] = kind === 'pr' ? ['pullRequest', 'closingIssuesReferences(first:100)', 'story'] as const : ['issue', 'closedByPullRequestsReferences(first:100,includeClosedPrs:true)', 'pr'] as const
  const out = (await gh.run(['api', 'graphql', '-f', `query=${relatedQuery(node, list)}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`], { repo })).stdout
  const view = z.object({ data: z.object({ repository: z.record(z.string(), z.record(z.string(), RelatedList)) }) }).parse(JSON.parse(out))
  const found = Object.values(view.data.repository[node] ?? {})[0]
  if (found === undefined || found.pageInfo.hasNextPage) throw new Error(`the related list of ${repo}#${number} was not read whole`)
  return found.nodes.map((n) => `${as}:${n.repository.nameWithOwner}#${n.number}` as const)
}

const ChecksQuery = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid mergeable commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{__typename ... on CheckRun{name status conclusion startedAt completedAt} ... on StatusContext{context state createdAt}}}}}}}}}}`
const Check = z.object({ __typename: z.string(), name: z.string().nullish(), context: z.string().nullish(), startedAt: z.string().nullish(), status: z.string().nullish(), conclusion: z.string().nullish(), state: z.string().nullish(), completedAt: z.string().nullish(), createdAt: z.string().nullish() })
const ChecksView = z.object({ data: z.object({ repository: z.object({ pullRequest: z.object({
  headRefOid: z.string().min(1), mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']),
  commits: z.object({ nodes: z.array(z.object({ commit: z.object({ statusCheckRollup: z.object({ contexts: z.object({ pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }), nodes: z.array(Check) }) }).nullable() }) })) }),
}).nullable() }).nullable() }) })

/** A fresh, conservative read: absent timestamps or unfinished checks never qualify for a stale wake. */
export async function readPrChecks(gh: Pick<GitHubPort, 'run'>, pr: { repo: string; number: number }, tiers?: { ready?: readonly string[] }): Promise<{ headSha: string; checks: 'success' | 'failure' | 'pending' | 'none'; mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'; completedAt: string | null }> {
  const [owner, name, extra] = pr.repo.split('/')
  if (!owner || !name || extra !== undefined) throw new Error(`invalid repository ${pr.repo}`)
  let checks: z.infer<typeof Check>[] = []
  const cursors = new Set<string>()
  let after: string | null = null
  let headSha: string | null = null
  let mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null = null
  for (;;) {
    const args: string[] = ['api', 'graphql', '-f', `query=${ChecksQuery}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${pr.number}`, ...(after === null ? [] : ['-f', `after=${after}`])]
    const view = ChecksView.parse(JSON.parse((await gh.run(args, { repo: pr.repo })).stdout)).data.repository?.pullRequest
    if (view == null) throw new Error(`PR ${pr.repo}#${pr.number} not found`)
    if (headSha !== null && (headSha !== view.headRefOid || mergeable !== view.mergeable)) throw new Error('PR changed while reading checks')
    headSha = view.headRefOid
    mergeable = view.mergeable
    const context = view.commits.nodes[0]?.commit.statusCheckRollup?.contexts
    if (context === undefined) break
    checks.push(...context.nodes)
    if (!context.pageInfo.hasNextPage) break
    after = context.pageInfo.endCursor
    if (after === null || cursors.has(after)) throw new Error('checks pagination did not advance')
    cursors.add(after)
  }
  checks = collapseContexts(checks)
  if (checks.length === 0) return { headSha: headSha!, checks: 'none', mergeable: mergeable!, completedAt: null }
  // docketship#4563: a repo that sets `checks.ready` reads its ready contexts alone; a missing one reads pending, as `readyChecks` (src/core/checks.ts) reads a snapshot.
  const ready = tiers?.ready
  if (ready !== undefined && ready.length > 0) {
    const nameOf = (c: z.infer<typeof Check>): string => (c.__typename === 'CheckRun' ? c.name : c.context) ?? ''
    const named = new Set(ready)
    checks = checks.filter((c) => named.has(nameOf(c)))
    if (ready.some((name) => !checks.some((c) => nameOf(c) === name))) return { headSha: headSha!, checks: 'pending', mergeable: mergeable!, completedAt: null }
  }
  let latest = 0
  let failed = false
  for (const check of checks) {
    const terminal = check.__typename === 'CheckRun' ? checkRunFinished(check) && !!check.conclusion : check.__typename === 'StatusContext' && ['SUCCESS', 'FAILURE', 'ERROR'].includes(check.state ?? '')
    const at = Date.parse(check.__typename === 'CheckRun' ? check.completedAt ?? '' : check.createdAt ?? '')
    if (!terminal || !Number.isFinite(at)) return { headSha: headSha!, checks: 'pending', mergeable: mergeable!, completedAt: null }
    latest = Math.max(latest, at)
    failed ||= check.__typename === 'CheckRun' ? !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(check.conclusion ?? '') : check.state !== 'SUCCESS'
  }
  return { headSha: headSha!, checks: failed ? 'failure' : 'success', mergeable: mergeable!, completedAt: new Date(latest).toISOString() }
}
