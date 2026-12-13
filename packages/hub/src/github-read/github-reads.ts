// Row lifecycle (reqts/row-lifecycle.md §6): the `gh` calls behind the reader that are not GraphQL graph reads.

import type { GitHubPort } from '../../../../src/ports/index.js'
import type { PoolRate } from './rate-budget.js'
import { z } from 'zod'
import { checkRunFinished, collapseContexts, isFailedConclusion } from '../../../../src/core/checks.js'
import type { RequiredCheckPr } from '../../../../src/core/model.js'

/** The answer to `issues?since=<newest held updatedAt>&state=all` with the held ETag. `changed` lists the issues the answer holds, or `null` when it is too long to read one by one. */
type RepoProbe =
  | { kind: 'unchanged'; etag: string; rate?: PoolRate }
  | { kind: 'changed'; etag: string | null; changed: Array<{ number: number; updatedAt: string }> | null; rate?: PoolRate }

/** The conditional probe of a repo's changed issues, given the ETag and newest `updatedAt` held for it. */
type RepoProbeFn = (repo: string, held: { etag: string | null; since: string | null }) => Promise<RepoProbe>

/** A probe whose answer lists this many issues is cut off by the page size, so the repo is read whole. */
const PROBE_PAGE = 100

const STATUS = /^HTTP\/[\d.]+ (\d{3})/m
const header = (head: string, name: string): string | null => new RegExp(`^${name}:\\s*(.+)$`, 'im').exec(head)?.[1]?.trim() ?? null

/** The REST pool as the `x-ratelimit-*` headers of a response report it. */
function restRateOf(head: string): PoolRate | undefined {
  const remaining = Number(header(head, 'x-ratelimit-remaining'))
  const limit = Number(header(head, 'x-ratelimit-limit'))
  const reset = Number(header(head, 'x-ratelimit-reset'))
  if (![remaining, limit, reset].every(Number.isFinite) || header(head, 'x-ratelimit-limit') === null) return undefined
  return { remaining, limit, resetAt: new Date(reset * 1000).toISOString() }
}

function split(raw: unknown): { head: string; body: string } {
  const text = typeof raw === 'string' ? raw : ''
  const at = text.search(/\r?\n\r?\n/)
  return at < 0 ? { head: text, body: '' } : { head: text.slice(0, at), body: text.slice(at).trim() }
}

/**
 * The conditional probe: `issues?since=<newest held updatedAt>&state=all` with the held ETag. A 304 costs nothing against the rate
 * limit. A 200 lists the issues updated since (pull requests skipped), or `null` when the page is full. Without a `since` it asks
 * for the newest-updated issue alone, which still yields the ETag a later probe holds.
 */
export function createRepoProbe(gh: Pick<GitHubPort, 'run'>): RepoProbeFn {
  return async (repo, held): Promise<RepoProbe> => {
    const path =
      held.since === null
        ? `repos/${repo}/issues?state=all&sort=updated&direction=desc&per_page=1`
        : `repos/${repo}/issues?since=${encodeURIComponent(held.since)}&state=all&sort=updated&direction=asc&per_page=${PROBE_PAGE}`
    const args = ['api', '-i', ...(held.etag === null ? [] : ['-H', `If-None-Match: ${held.etag}`]), path]
    let raw: unknown
    try {
      raw = (await gh.run(args, { repo })).stdout
    } catch (err) {
      // `gh` exits 1 on a 304 and prints the status line on stdout.
      const stdout: unknown = typeof err === 'object' && err !== null && 'stdout' in err ? err.stdout : undefined
      const { head } = split(stdout)
      const rate = restRateOf(head)
      if (Number(STATUS.exec(head)?.[1]) === 304 && held.etag !== null) return { kind: 'unchanged', etag: header(head, 'etag') ?? held.etag, ...(rate === undefined ? {} : { rate }) }
      throw err
    }
    const { head, body } = split(raw)
    const status = Number(STATUS.exec(head)?.[1])
    if (status !== 200) throw new Error(`gh api ${path}: unexpected status ${Number.isNaN(status) ? 'none' : status}`)
    const rate = restRateOf(head)
    let changed: Array<{ number: number; updatedAt: string }> | null = null
    try {
      const list: unknown = JSON.parse(body)
      if (Array.isArray(list) && list.length < PROBE_PAGE) {
        changed = list.flatMap((item: unknown) => {
          const entry = item as { number?: unknown; updated_at?: unknown; pull_request?: unknown }
          return typeof entry.number === 'number' && typeof entry.updated_at === 'string' && entry.pull_request === undefined ? [{ number: entry.number, updatedAt: entry.updated_at }] : []
        })
      }
    } catch {
      changed = null
    }
    return { kind: 'changed', etag: header(head, 'etag'), changed, ...(rate === undefined ? {} : { rate }) }
  }
}

const RequiredChecksQuery = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){state headRefOid commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{__typename ... on CheckRun{name status conclusion startedAt completedAt isRequired(pullRequestNumber:$number)} ... on StatusContext{context state createdAt isRequired(pullRequestNumber:$number)}}}}}}}}}}`
const Context = z.discriminatedUnion('__typename', [
  z.object({ __typename: z.literal('CheckRun'), name: z.string(), status: z.string(), conclusion: z.string().nullable(), startedAt: z.string().nullish(), completedAt: z.string().nullish(), isRequired: z.boolean() }),
  z.object({ __typename: z.literal('StatusContext'), context: z.string(), state: z.string(), createdAt: z.string().nullish(), isRequired: z.boolean() }),
])
const CheckPage = z.object({ data: z.object({ repository: z.object({ pullRequest: z.object({
  state: z.literal('OPEN'), headRefOid: z.string(), commits: z.object({ nodes: z.array(z.object({ commit: z.object({
    statusCheckRollup: z.object({ contexts: z.object({ nodes: z.array(Context), pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }) }) }).nullable(),
  }) })) }),
}) }) }) })

/** docketship#3983: state, head sha and queue membership of one PR, read live (a snapshot can lag a queue entry's arrival or removal). */
const QueueStateQuery = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){state headRefOid isInMergeQueue mergeQueueEntry{state position} autoMergeRequest{enabledAt}}}}'
const QueueStatePage = z.object({ data: z.object({ repository: z.object({ pullRequest: z.object({ state: z.string(), headRefOid: z.string().nullable(), isInMergeQueue: z.boolean().optional(), mergeQueueEntry: z.object({ state: z.string(), position: z.number() }).nullable().optional(), autoMergeRequest: z.object({}).passthrough().nullable().optional() }) }) }) })

/** One single-PR GraphQL read for the `queue-ejected` check. A PR is in the queue when GitHub says so or reports an entry for it; `autoMerge` is true while GitHub holds an auto-merge request (docketship#5308). Throws when the call fails or the PR is absent. */
export async function readQueueState(gh: Pick<GitHubPort, 'run'>, repo: string, number: number): Promise<{ state: string; headSha: string | null; inQueue: boolean; autoMerge: boolean }> {
  const [owner, name, extra] = repo.split('/')
  if (!owner || !name || extra !== undefined) throw new Error(`invalid repo ${repo}`)
  const args = ['api', 'graphql', '-f', `query=${QueueStateQuery}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`]
  const pull = QueueStatePage.parse(JSON.parse((await gh.run(args, { repo })).stdout)).data.repository.pullRequest
  return { state: pull.state, headSha: pull.headRefOid, inQueue: pull.isInMergeQueue === true || (pull.mergeQueueEntry ?? null) !== null, autoMerge: (pull.autoMergeRequest ?? null) !== null }
}

/** docketship#4067: whether the repo allows auto-merge (`allow_auto_merge` of `GET /repos/{repo}`). Throws when the call fails or answers neither `true` nor `false`. */
export async function readAutoMergeAllowed(gh: Pick<GitHubPort, 'run'>, repo: string): Promise<boolean> {
  const out = (await gh.run(['api', `repos/${repo}`, '--jq', '.allow_auto_merge'], { repo })).stdout.trim()
  if (out === 'true' || out === 'false') return out === 'true'
  throw new Error(`gh api repos/${repo} printed "${out.slice(0, 40)}" for allow_auto_merge`)
}

/** docketship#4067: the time of the newest commit on `baseRef` that touched `.github/workflows` after `since`, or null when none did. Throws when the call fails. */
export async function readWorkflowChange(gh: Pick<GitHubPort, 'run'>, repo: string, baseRef: string, since: string): Promise<string | null> {
  const args = ['api', `repos/${repo}/commits?sha=${encodeURIComponent(baseRef)}&path=.github/workflows&since=${encodeURIComponent(since)}&per_page=1`, '--jq', '.[0].commit.committer.date // empty']
  const out = (await gh.run(args, { repo })).stdout.trim()
  return out === '' ? null : out
}

/** A fresh all-open-PR read; partial pages or a moving head fail closed. */
export async function readRequiredChecks(gh: Pick<GitHubPort, 'run'>, repo: string): Promise<RequiredCheckPr[]> {
  const [owner, name, extra] = repo.split('/')
  if (!owner || !name || extra !== undefined) throw new Error(`invalid repo ${repo}`)
  const list = async () => {
    const raw = (await gh.run(['api', '--paginate', `repos/${repo}/pulls?state=open&per_page=100`, '--jq', '.[] | {number, sha: .head.sha}'], { repo })).stdout
    const result = raw.split('\n').filter((line) => line.trim()).map((line) => z.object({ number: z.number().int().positive(), sha: z.string().min(1) }).parse(JSON.parse(line)))
    if (new Set(result.map((p) => p.number)).size !== result.length) throw new Error('open PR list changed during pagination')
    return result.sort((a, b) => a.number - b.number)
  }
  const listed = await list()
  const prs: RequiredCheckPr[] = []
  for (const pr of listed) {
    const checks: RequiredCheckPr['checks'] = []
    const contextNodes: z.infer<typeof Context>[] = []
    let after: string | null = null
    const cursors = new Set<string>()
    for (;;) {
      const args = ['api', 'graphql', '-f', `query=${RequiredChecksQuery}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${pr.number}`]
      if (after !== null) args.push('-f', `after=${after}`)
      const page = CheckPage.parse(JSON.parse((await gh.run(args, { repo })).stdout)).data.repository.pullRequest
      if (page.headRefOid !== pr.sha) throw new Error(`PR #${pr.number} changed while reading checks`)
      const context = page.commits.nodes[0]?.commit.statusCheckRollup?.contexts
      if (context === undefined) break
      contextNodes.push(...context.nodes)
      if (!context.pageInfo.hasNextPage) break
      after = context.pageInfo.endCursor
      if (after === null || cursors.has(after)) throw new Error('check pagination did not advance')
      cursors.add(after)
    }
    // #1927: a re-run check leaves its earlier run in the rollup, so only the newest run per check name counts.
    for (const item of collapseContexts(contextNodes)) {
      if (item.__typename === 'CheckRun') {
        const state = !checkRunFinished(item) || item.conclusion === null ? 'pending' : ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(item.conclusion) ? 'success' : isFailedConclusion(item.conclusion) ? 'failure' : 'pending'
        checks.push({ name: item.name, state, required: item.isRequired })
      } else {
        const state = item.state === 'SUCCESS' ? 'success' : isFailedConclusion(item.state) ? 'failure' : 'pending'
        checks.push({ name: item.context, state, required: item.isRequired })
      }
    }
    prs.push({ number: pr.number, headSha: pr.sha, checks })
  }
  const current = await list()
  if (JSON.stringify(current) !== JSON.stringify(listed)) throw new Error('open PR list changed while reading checks')
  return prs
}
