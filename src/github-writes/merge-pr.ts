import { z } from 'zod'
import { collapseContexts, rollupVerdict } from '../core/checks.js'
import { parseIssueUrl } from './issue-ref.js'
import { isEpic } from '../producer/issue-graph/classify.js'
import type { ActionTarget } from '../../packages/hub/src/rows/action-target.js'
import type { GitHubPort } from '../ports/index.js'
import type { PolicyValues } from '../policy/keys.js'
import type { PreMerge } from './pre-merge.js'
import type { ReviewedStore } from '../state/reviewed-store.js'

import { errorMessage } from '../util/errors.js'
import { BEHIND_BASE, createCarriedPresses, type CarriedPress, type PressDeps, type PressOutcome, updateBehindBranch } from './carried-press.js'
import { MergeRefusedError } from './merge-refused.js'
import { ownerName } from '../core/owner.js'
import { DONE_WHEN_CONTEXT, UNTRUSTED_BODY_VALUE } from '../core/done-when-line.js'
export { MergeRefusedError }
// INBOX-7 (#26): the Merge and Mark reviewed buttons of a PR row. Everything is read through `gh` at click time,
// never in the poll loop, so a PR that went red or conflicted since the last fetch is refused with its reason.

const PR_ID = /^pr:([^#]+)#(\d+)$/
const NEEDS_REVIEW = 'needs-review'
const MERGE_COMMIT_LABEL = 'merge-commit'

const PrViewSchema = z.object({
  state: z.string(),
  isDraft: z.boolean(),
  mergeable: z.string(),
  labels: z.array(z.object({ name: z.string() })),
  headRefOid: z.string().min(1),
  baseRefName: z.string().min(1),
  closingIssuesReferences: z.array(z.object({ url: z.string() })),
})

const CheckContext = z.object({ __typename: z.string(), name: z.string().nullish(), context: z.string().nullish(), status: z.string().nullish(), conclusion: z.string().nullish(), state: z.string().nullish(), description: z.string().nullish(), startedAt: z.string().nullish(), completedAt: z.string().nullish(), createdAt: z.string().nullish() })
type CheckContext = z.infer<typeof CheckContext>

// `gh pr view --json statusCheckRollup` also reads checkSuite.workflowRun, which a GitHub App token without Actions read is denied
// ("Resource not accessible by integration"). This query reads only the fields `checksProblem` needs.
const ChecksQuery = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{__typename ... on CheckRun{name status conclusion startedAt completedAt} ... on StatusContext{context state description createdAt}}}}}}}}}}`
const ChecksPage = z.object({ data: z.object({ repository: z.object({ pullRequest: z.object({ commits: z.object({ nodes: z.array(z.object({ commit: z.object({
  oid: z.string(),
  statusCheckRollup: z.object({ contexts: z.object({ nodes: z.array(CheckContext), pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }) }) }).nullable(),
}) })) }) }) }) }) })

// reqts/merge-queue-enqueue.md: `GET repos/{o}/{r}/rules/branches/{branch}` lists every rule that applies to the branch; a `merge_queue` rule means a direct merge is refused.
const BranchRulesSchema = z.array(z.object({ type: z.string() }))

const RepoViewSchema = z.object({ defaultBranchRef: z.object({ name: z.string() }) })

// docketship#4801: `blocked_by` in the summary counts the open blockers, including one the list leaves out because the token cannot read its repo.
const BlockerCountSchema = z.object({ issue_dependencies_summary: z.object({ blocked_by: z.number() }) })
const BlockerListSchema = z.array(z.object({ number: z.number(), state: z.string(), repository_url: z.string() }))

// docketship#1833: GitHub refuses GraphQL mergePullRequest (`gh pr merge`) for a PR in a stack and points at the asynchronous REST merge.
const STACKED = /part of a stack and must be merged using the asynchronous merge/
// docketship#4611: GitHub refuses GraphQL enablePullRequestAutoMerge (`gh pr merge --auto`) for a PR in a stack, on a merge-queue base too.
const STACKED_AUTO = /Auto-merge is not supported for stacked pull requests/
const AsyncMergeSchema = z.object({ status: z.string(), details: z.object({ uuid: z.string().optional(), message: z.string().optional() }).passthrough().optional() })
const ASYNC_POLLS = 10
const ASYNC_POLL_MS = 1000

/** A token that lacks a permission is refused by GitHub this way; granting the permission clears it, so the sha is not spent. */
const DENIED = /Resource not accessible by integration/

function prRef(option: ActionTarget): { repo: string; number: number } {
  const match = option.kind === 'pr' ? PR_ID.exec(option.id) : null
  if (match === null) throw new MergeRefusedError(`${option.id} is not a pull request row`)
  return { repo: match[1] ?? '', number: Number(match[2]) }
}

/** Runs one `gh` read; a permission denial becomes a retryable refusal. */
async function ghRead(gh: Pick<GitHubPort, 'run'>, args: string[]): Promise<string> {
  try {
    return (await gh.run(args)).stdout
  } catch (error) {
    const message = errorMessage(error)
    if (DENIED.test(message)) throw new MergeRefusedError(`the GitHub token cannot read this PR: ${message}`, { retryable: true })
    throw error
  }
}

/** Whether the rules on `base` include a merge queue; null when the read fails or the answer is not a rule list. The merge batch waits on a null (docketship#4084). */
export async function readMergeQueue(gh: Pick<GitHubPort, 'run'>, repo: string, base: string): Promise<boolean | null> {
  try {
    const rules = BranchRulesSchema.parse(JSON.parse((await gh.run(['api', `repos/${repo}/rules/branches/${encodeURIComponent(base)}?per_page=100`])).stdout))
    return rules.some((rule) => rule.type === 'merge_queue')
  } catch {
    return null
  }
}

/** True when the rules on `base` include a merge queue. A read that fails reads as no queue, so a repo with no queue merges as it always did. */
const requiresMergeQueue = async (gh: Pick<GitHubPort, 'run'>, repo: string, base: string): Promise<boolean> => (await readMergeQueue(gh, repo, base)) === true

const readPr = async (gh: Pick<GitHubPort, 'run'>, repo: string, number: number) =>
  PrViewSchema.parse(JSON.parse(await ghRead(gh, ['pr', 'view', String(number), '--repo', repo, '--json', 'state,isDraft,mergeable,labels,headRefOid,baseRefName,closingIssuesReferences'])))

/** Every check context on `headSha`, across pages, with a re-run check's superseded runs dropped (#1927). Checks read from another commit refuse retryably: the head moved mid-read. */
async function readChecks(gh: Pick<GitHubPort, 'run'>, repo: string, number: number, headSha: string): Promise<CheckContext[]> {
  const [owner, name] = repo.split('/')
  const contexts: CheckContext[] = []
  let after: string | null = null
  for (;;) {
    const args = ['api', 'graphql', '-f', `query=${ChecksQuery}`, '-f', `owner=${owner ?? ''}`, '-f', `name=${name ?? ''}`, '-F', `number=${number}`]
    if (after !== null) args.push('-f', `after=${after}`)
    const commit = ChecksPage.parse(JSON.parse(await ghRead(gh, args))).data.repository.pullRequest.commits.nodes[0]?.commit
    if (commit === undefined) return collapseContexts(contexts)
    if (commit.oid !== headSha) throw new MergeRefusedError(`#${number} moved while its checks were read; try again`, { retryable: true })
    const page = commit.statusCheckRollup?.contexts
    if (page === undefined) return collapseContexts(contexts)
    contexts.push(...page.nodes)
    if (!page.pageInfo.hasNextPage || page.pageInfo.endCursor === null || page.pageInfo.endCursor === after) return collapseContexts(contexts)
    after = page.pageInfo.endCursor
  }
}

/**
 * docketship#4279: `docketship/done-when` pending with `untrusted body: <ref>` means done-check judged the closing issue's author untrusted and ran no command. That status never
 * clears on its own, so a press (the owner reading the PR) does not wait on it. Any other pending or failed context, done-when included, still counts.
 */
function withoutUntrustedBodyHold(rollup: CheckContext[]): CheckContext[] {
  return rollup.filter((c) => !(c.__typename === 'StatusContext' && c.context === DONE_WHEN_CONTEXT && c.state === 'PENDING' && (c.description ?? '').startsWith(UNTRUSTED_BODY_VALUE)))
}

/**
 * docketship#4801: the open issues that block an issue the PR closes, read from GitHub now. The hub's copy can lack a link GitHub already has. A blocker the same PR closes holds nothing:
 * it closes only when the PR merges. A blocker GitHub counts and does not list is named by the issue it blocks.
 */
async function openBlockers(gh: Pick<GitHubPort, 'run'>, prNumber: number, closes: readonly { repo: string; number: number }[]): Promise<string[]> {
  const own = new Set(closes.map((issue) => `${issue.repo}#${issue.number}`.toLowerCase()))
  const blockers = new Set<string>()
  for (const issue of closes) {
    const ref = `${issue.repo}#${issue.number}`
    const path = `repos/${issue.repo}/issues/${issue.number}`
    try {
      const open = BlockerCountSchema.parse(JSON.parse((await gh.run(['api', path])).stdout)).issue_dependencies_summary.blocked_by
      if (open === 0) continue
      const listed = BlockerListSchema.parse(JSON.parse((await gh.run(['api', `${path}/dependencies/blocked_by?per_page=100`])).stdout)).filter((b) => b.state === 'open')
      for (const blocker of listed) {
        const name = `${blocker.repository_url.split('/').slice(-2).join('/')}#${blocker.number}`
        if (!own.has(name.toLowerCase())) blockers.add(name)
      }
      if (open > listed.length) blockers.add(`an issue this GitHub token cannot read (on ${ref})`)
    } catch (error) {
      throw new MergeRefusedError(`#${prNumber}: could not read the blocked_by links of ${ref}: ${errorMessage(error)}`, { retryable: true, offerNext: true })
    }
  }
  return [...blockers]
}

/** The issues the PR closes, from GitHub's own list of closing references. */
const closingIssues = (refs: readonly { url: string }[]): { repo: string; number: number }[] =>
  refs.flatMap((ref) => {
    const parsed = parseIssueUrl(ref.url, 'any-host-exact')
    return parsed === null ? [] : [parsed]
  })

/** `failing` or `running` when the rollup has such a check, else `null`. A rollup with no checks passes (the PR row's `no CI` hold covers that case). */
function checksProblem(rollup: CheckContext[]): 'failing' | 'running' | null {
  const verdict = rollupVerdict(rollup)
  return verdict === 'failure' ? 'failing' : verdict === 'pending' ? 'running' : null
}

/**
 * `queued`: the PR went into the base branch's merge queue (or got auto-merge until its checks pass); it has not merged, so no linked issue is closed.
 * docketship#5139, `updating`: the PR was behind a strict base, so a press updated its branch; it has not merged, and `finishPresses` merges it.
 */
export interface MergeResult {
  ok: true
  closedIssues: number[]
  queued?: true
  updating?: true
}

/** The check names of a rollup: a CheckRun's `name`, a StatusContext's `context`. */
const namesOf = (rollup: readonly CheckContext[]): string[] => [...new Set(rollup.flatMap((c) => c.name ?? c.context ?? []))]

/**
 * reqts/queue-merge-landing.md: what the merger tells the hub's landing module, so a PR the merge queue merges later gets the post-merge steps once. A hook never throws
 * (the module warns and answers); the merger does not guard it.
 */
export interface MergeLanding {
  /** After `gh pr merge --auto` queued the PR at `headSha`. `lane` is the auto-merge effect, `press` the Merge buttons. */
  queued(pr: { repo: string; number: number }, headSha: string, via: 'lane' | 'press'): Promise<void>
  /**
   * Before a direct `gh pr merge`: a PR with a queued record and no landed one gets a hold, so the merged delivery of this very merge runs nothing. `landed` is called after the merge's own
   * `closeLinked`; `release` when the merge failed. `null` when no queued record is owed.
   */
  holdDirect(pr: { repo: string; number: number }): Promise<{ landed(): Promise<void>; release(): Promise<void> } | null>
  /** #4414: after a Merge press merged the PR directly at `headSha`, so the story's `cmd:` items owe one run at the merge commit. The auto-merge effect's direct merge triggers on its own and does not call this. */
  pressMerged(pr: { repo: string; number: number }, headSha: string): Promise<void>
}

export interface MergerDeps {
  gh: Pick<GitHubPort, 'run'>
  /** docketship#5381: the runner for the story-issue close, which names its repo in `opts.repo`; the hub passes `tokenWriteGh`, so the close posts as the App. Absent: the close runs on `gh` and names no repo. */
  writeGh?: Pick<GitHubPort, 'run'>
  reviewed: Pick<ReviewedStore, 'get' | 'has' | 'mark'>
  /** #431: reads one issue back from GitHub after this module closes it, so its story row is not left open until a webhook or poll. */
  readIssue?(repo: string, number: number): Promise<unknown>
  /** #1001: the repo's committed override file (`.github/docketship.yml`), or null. Its `merge_method` maps a base branch to a merge method. */
  repoFile?(repo: string): Promise<PolicyValues | null>
  /** #1833: the wait between reads of an asynchronous merge's result. */
  sleep?(ms: number): Promise<void>
  /** reqts/queue-merge-landing.md: the hub's landing hooks. Absent: a queued merge leaves no record and a direct merge takes no hold. */
  landing?: MergeLanding
  /** docketship#4566: the repo's `pre_merge` command, run before any merge call of the lane's `mergeAtHead`; a rejection sends no merge call. A Merge press never runs it. Absent: the lane merges as before. */
  preMerge?: PreMerge
  /** docketship#5139: where a Merge press on a PR behind a strict base is carried. Absent: such a press fails with GitHub's refusal. */
  presses?: PressDeps
}

/** The routing of an asynchronous merge: `direct_merge` merges now with a method, `merge_queue` adds the PR to the base branch's queue, which picks the method. */
type AsyncRoute = { action: 'direct_merge'; method: string } | { action: 'merge_queue' }

/**
 * #1833, #4611: sends `PUT pulls/{n}/merge-async` and reads the result by uuid until it settles. A direct merge settles `merged`; a queue call settles `enqueued`
 * (or `merged`, when GitHub merged the PR itself). A `failed` result refuses with GitHub's message. A result still pending after the polls, a 409 for an earlier request,
 * or a failed read of the result refuses retryably.
 */
async function mergeAsync(gh: Pick<GitHubPort, 'run'>, sleep: (ms: number) => Promise<void>, repo: string, number: number, route: AsyncRoute, headSha: string): Promise<'merged' | 'enqueued'> {
  const path = `repos/${repo}/pulls/${number}/merge-async`
  const queueing = route.action === 'merge_queue'
  const pending = (why: string): MergeRefusedError => new MergeRefusedError(`GitHub is still ${queueing ? 'queueing' : 'merging'} #${number} (${why}); try again in a moment`, { retryable: true })
  const fields = route.action === 'direct_merge' ? ['-f', `merge_method=${route.method}`, '-f', 'merge_action=direct_merge'] : ['-f', 'merge_action=merge_queue']
  let result: z.infer<typeof AsyncMergeSchema>
  try {
    result = AsyncMergeSchema.parse(JSON.parse((await gh.run(['api', path, '-X', 'PUT', ...fields, '-f', `sha=${headSha}`])).stdout))
  } catch (error) {
    // `gh api` exits non-zero on HTTP 409, which GitHub answers while an earlier request for this PR is still running.
    if (/HTTP 409/.test(errorMessage(error))) throw pending('an earlier request is running')
    throw error
  }
  for (let poll = 0; result.status === 'pending' && poll < ASYNC_POLLS; poll++) {
    const uuid = result.details?.uuid
    if (uuid === undefined) break
    await sleep(ASYNC_POLL_MS)
    try {
      result = AsyncMergeSchema.parse(JSON.parse((await gh.run(['api', `${path}/${uuid}`])).stdout))
    } catch (error) {
      // The request was accepted; a failed read of its result does not mean it failed.
      throw pending(`its result could not be read: ${errorMessage(error)}`)
    }
  }
  if (result.status === 'merged') return 'merged'
  if (result.status === 'enqueued' && queueing) return 'enqueued'
  if (result.status === 'pending') throw pending('its result is pending')
  throw new MergeRefusedError(`GitHub could not ${queueing ? 'queue' : 'merge'} #${number}: ${result.details?.message ?? result.status}`)
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export function createMerger({ gh, writeGh, reviewed, readIssue, repoFile, sleep = wait, landing, preMerge, presses }: MergerDeps): {
  /** `headSha` is the head the page showed; absent, the row's own `headSha`, then the head this call reads. `gh pr merge` always gets `--match-head-commit`. */
  mergeOption(option: ActionTarget, headSha?: string): Promise<MergeResult>
  /** #313: the auto-merge effect. Merges only the head `headSha` the automation record names (`--match-head-commit`), and checks no review record. */
  mergeAtHead(pr: { repo: string; number: number }, headSha: string): Promise<MergeResult>
  /** reqts/queue-merge-landing.md: the `closeLinked` of a PR the merge queue merged. A PR that does not read `MERGED` answers `landed: false` and changes nothing. */
  landMerged(pr: { repo: string; number: number }): Promise<{ landed: false } | { landed: true; closedIssues: number[] }>
  markReviewed(option: ActionTarget): Promise<void>
  /** docketship#1937: `gh pr close` on an open PR; no merge, no comment. */
  closePr(option: ActionTarget): Promise<void>
  /** docketship#5139: one pass over the carried presses; empty with no `presses`. */
  finishPresses(): Promise<PressOutcome[]>
} {
  const carried = presses === undefined ? undefined : createCarriedPresses({
    ...presses,
    gh,
    reviewed,
    readPr: (repo, number) => readPr(gh, repo, number),
    checkNames: async (repo, number, headSha) => namesOf(await readChecks(gh, repo, number, headSha)),
    merge: (repo, number, headSha, press) => mergePr(repo, number, { headSha, press }),
  })

  async function mergeOption(option: ActionTarget, headSha?: string): Promise<MergeResult> {
    const { repo, number } = prRef(option)
    const shown = headSha ?? option.headSha
    return mergePr(repo, number, { ...(shown === undefined ? {} : { headSha: shown }) })
  }

  async function mergeAtHead(target: { repo: string; number: number }, headSha: string): Promise<MergeResult> {
    return mergePr(target.repo, target.number, { headSha, mergedIsDone: true })
  }

  async function landMerged(target: { repo: string; number: number }): Promise<{ landed: false } | { landed: true; closedIssues: number[] }> {
    const pr = await readPr(gh, target.repo, target.number)
    if (pr.state !== 'MERGED') return { landed: false }
    const defaultBranch = RepoViewSchema.parse(JSON.parse((await gh.run(['repo', 'view', target.repo, '--json', 'defaultBranchRef'])).stdout)).defaultBranchRef.name
    return { landed: true, closedIssues: (await closeLinked(target.number, pr, defaultBranch)).closedIssues }
  }

  async function mergePr(repo: string, number: number, how: { headSha?: string; mergedIsDone?: boolean; press?: CarriedPress }): Promise<MergeResult> {
    const { headSha } = how
    const pr = await readPr(gh, repo, number)
    if (headSha !== undefined && pr.headRefOid !== headSha) throw new MergeRefusedError('PR changed, review again')
    // The auto-merge effect's goal is the recorded head merged. GitHub's own auto-merge can get there first (live, #2484 on 2026-11-08), and that is not a failure.
    const merged = how.mergedIsDone === true && pr.state === 'MERGED'
    const via = how.mergedIsDone === true ? 'lane' : 'press'
    const checks = merged ? [] : await checkOpen(repo, number, pr, via)
    const defaultBranch = RepoViewSchema.parse(JSON.parse((await gh.run(['repo', 'view', repo, '--json', 'defaultBranchRef'])).stdout)).defaultBranchRef.name
    const opened = merged ? null : await mergeOpen(repo, number, pr, headSha, via)
    if (opened?.queued === true) return { ok: true, closedIssues: [], queued: true }
    if (opened?.behind !== undefined) {
      await opened.behind.carried.update(repo, number, { head: headSha ?? pr.headRefOid, base: pr.baseRefName, checks: how.press?.checks ?? checks, ...(how.press === undefined ? {} : { at: how.press.at }) })
      return { ok: true, closedIssues: [], updating: true }
    }
    try {
      return await closeLinked(number, pr, defaultBranch)
    } finally {
      // The merge happened whether or not every linked issue closed: the merged delivery that follows has nothing owed.
      await opened?.hold?.landed()
      // #4414: a Merge press owes the post-merge run the lane's direct merge gets from the auto-merge effect.
      if (opened !== null && how.mergedIsDone !== true) await landing?.pressMerged({ repo, number }, headSha ?? pr.headRefOid)
    }
  }

  /** The refusals for an open PR; answers the check names on its head. */
  async function checkOpen(repo: string, number: number, pr: Awaited<ReturnType<typeof readPr>>, via: 'lane' | 'press'): Promise<string[]> {
    if (pr.state !== 'OPEN') throw new MergeRefusedError(`#${number} is ${pr.state.toLowerCase()}, not open`)
    if (pr.isDraft) throw new MergeRefusedError(`#${number} is a draft`)
    // #818, #3191: the owner's Merge press on a held PR's card is the review, so a PR in review needs no Mark reviewed first. The needs-review label below still refuses, and `--match-head-commit` pins the head the page showed.
    if (pr.labels.some((l) => l.name === NEEDS_REVIEW)) throw new MergeRefusedError(`#${number} still carries the ${NEEDS_REVIEW} label; mark it reviewed first`)
    if (pr.mergeable === 'CONFLICTING') throw new MergeRefusedError(`#${number} has a merge conflict with ${pr.baseRefName}`)
    if (pr.mergeable === 'UNKNOWN') throw new MergeRefusedError(`GitHub has not computed whether #${number} merges cleanly; try again in a moment`, { retryable: true })
    const rollup = await readChecks(gh, repo, number, pr.headRefOid)
    // The merge lane has no human behind it, so it keeps waiting on the untrusted-body status.
    const problem = checksProblem(via === 'press' ? withoutUntrustedBodyHold(rollup) : rollup)
    if (problem === 'failing') throw new MergeRefusedError(`#${number} has checks failing`)
    if (problem === 'running') throw new MergeRefusedError(`#${number} has checks still running`, { retryable: true })
    return namesOf(rollup)
  }

  /** docketship#4801: the merge lane's refusal while an issue the PR closes is blocked on GitHub. A head the owner marked reviewed skips every hold, this one too; a Merge press never gets here. */
  async function checkBlockers(repo: string, number: number, pr: Awaited<ReturnType<typeof readPr>>, headSha: string): Promise<void> {
    if (reviewed.has(`pr:${repo}#${number}`, headSha)) return
    const blockers = await openBlockers(gh, number, closingIssues(pr.closingIssuesReferences))
    if (blockers.length > 0) throw new MergeRefusedError(`#${number} closes an issue still blocked by ${blockers.join(', ')}`, { retryable: true, offerNext: true })
  }

  /**
   * The `gh pr merge` call for an open PR that passed `checkOpen`: `queued` when its base branch has a merge queue, else a direct merge, whose `hold` (reqts/queue-merge-landing.md) the caller
   * marks landed once the merge's own `closeLinked` ran. `behind`: GitHub refused a press because the head is behind a strict base, and the caller updates the branch. The lane's refusal of the same kind updates the branch here and throws retryably.
   */
  async function mergeOpen(repo: string, number: number, pr: Awaited<ReturnType<typeof readPr>>, headSha: string | undefined, via: 'lane' | 'press'): Promise<
    | { queued: true; behind?: undefined; hold?: undefined }
    | { queued?: undefined; behind: { carried: NonNullable<typeof carried> }; hold?: undefined }
    | { queued?: undefined; behind?: undefined; hold: Awaited<ReturnType<MergeLanding['holdDirect']>> | undefined }
  > {
    const at = headSha ?? pr.headRefOid
    // docketship#4566: the lane runs the repo's pre-merge command before either merge call, on a queue branch and on one without. A person's press (`via: 'press'`) merges without it.
    if (via === 'lane') await preMerge?.({ repo, number, base: pr.baseRefName, headSha: at })
    // docketship#4801: after pre_merge, which can run for minutes, so a link added while it ran holds too.
    if (via === 'lane') await checkBlockers(repo, number, pr, at)
    // reqts/merge-queue-enqueue.md: a queue refuses a direct merge. `gh` sets auto-merge itself on a queue branch and the queue picks the merge method, so no method flag goes out.
    if (await requiresMergeQueue(gh, repo, pr.baseRefName)) {
      let settled: 'merged' | 'enqueued' = 'enqueued'
      try {
        await gh.run(['pr', 'merge', String(number), '--repo', repo, '--auto', '--match-head-commit', at])
      } catch (error) {
        if (!STACKED_AUTO.test(errorMessage(error))) throw error
        // docketship#4611: GitHub refuses auto-merge for a PR in a stack, so the PR goes into the queue through the call `gh stack merge` sends (verified: tests/fixtures/merge-queue-stack/recorded-run.txt).
        settled = await mergeAsync(gh, sleep, repo, number, { action: 'merge_queue' }, at)
      }
      // GitHub merged the PR itself: no queue entry is owed, and the caller closes the linked issues.
      if (settled === 'merged') return { hold: undefined }
      await landing?.queued({ repo, number }, at, via)
      return { queued: true }
    }
    // #1001: a release or reconcile PR keeps its merge parents; #1146: the repo file's `merge_method` maps a base branch to squash, merge or rebase, and a base it does not list squashes.
    const byBase = (await repoFile?.(repo))?.merge_method?.[pr.baseRefName]
    const method = pr.labels.some((l) => l.name === MERGE_COMMIT_LABEL) ? 'merge' : (byBase ?? 'squash')
    const hold = await landing?.holdDirect({ repo, number })
    try {
      try {
        await gh.run(['pr', 'merge', String(number), '--repo', repo, `--${method}`, '--match-head-commit', at])
      } catch (error) {
        if (!STACKED.test(errorMessage(error))) throw error
        await mergeAsync(gh, sleep, repo, number, { action: 'direct_merge', method }, at)
      }
    } catch (error) {
      await hold?.release()
      if (!BEHIND_BASE.test(errorMessage(error))) throw error
      if (via === 'lane') {
        // docketship#5143: the lane updates the branch and keeps the sha unspent; the new head is a candidate on its own, under every lane hold.
        await updateBehindBranch(gh, repo, number, { head: at, base: pr.baseRefName }, { onConflict: 'resolve the conflict', offerNext: true })
        throw new MergeRefusedError(`#${number} is behind ${pr.baseRefName}; GitHub is updating its branch, so the merge waits for the new head`, { retryable: true, updated: true })
      }
      if (carried !== undefined) return { behind: { carried } }
      throw error
    }
    return { hold }
  }

  /** docketship#4857: no epic closes without a passed verify run (`closeEpicActions`, src/core/automation.ts), so a merge leaves a linked epic open. A failed read throws, so the issue stays open. */
  async function isLinkedEpic(issue: { repo: string; number: number }): Promise<boolean> {
    const read = JSON.parse((await gh.run(['api', `repos/${issue.repo}/issues/${issue.number}`])).stdout) as { labels?: Array<{ name?: string }> }
    return isEpic((read.labels ?? []).flatMap((label) => label.name ?? []))
  }

  /** After a merge: GitHub closes a PR's linked issues only on the default branch, so this closes them for a PR merged into another base. A linked epic stays open. */
  async function closeLinked(number: number, pr: Awaited<ReturnType<typeof readPr>>, defaultBranch: string): Promise<MergeResult> {
    const issues = closingIssues(pr.closingIssuesReferences)
    // GitHub closes a PR's linked issues only when it merges into the repo's default branch.
    const closed: number[] = []
    if (pr.baseRefName !== defaultBranch) {
      const failed: string[] = []
      for (const issue of issues) {
        try {
          if (await isLinkedEpic(issue)) continue
          const close = ['api', `repos/${issue.repo}/issues/${issue.number}`, '-X', 'PATCH', '-f', 'state=closed', '-f', 'state_reason=completed']
          // `gh` may route a call that names its repo to a read-only runner (`createMergerGh`), so only `writeGh` gets the repo.
          await (writeGh === undefined ? gh.run(close) : writeGh.run(close, { repo: issue.repo }))
          closed.push(issue.number)
          await readIssue?.(issue.repo, issue.number)
        } catch (error) {
          failed.push(`${issue.repo}#${issue.number}: ${errorMessage(error)}`)
        }
      }
      if (failed.length > 0) throw new Error(`merged #${number}, but could not close ${failed.join('; ')}`)
    }
    return { ok: true, closedIssues: closed }
  }

  async function markReviewed(option: ActionTarget): Promise<void> {
    const { repo, number } = prRef(option)
    const pr = await readPr(gh, repo, number)
    if (pr.labels.some((l) => l.name === NEEDS_REVIEW)) {
      await gh.run(['api', `repos/${repo}/issues/${number}/labels/${NEEDS_REVIEW}`, '-X', 'DELETE'])
    }
    await gh.run(['api', `repos/${repo}/issues/${number}/comments`, '-f', `body=Marked reviewed by ${ownerName()} in docketship at ${pr.headRefOid.slice(0, 7)}.`])
    reviewed.mark(option.id, pr.headRefOid)
  }

  async function closePr(option: ActionTarget): Promise<void> {
    const { repo, number } = prRef(option)
    const pr = await readPr(gh, repo, number)
    if (pr.state !== 'OPEN') throw new MergeRefusedError(`#${number} is ${pr.state.toLowerCase()}, not open`)
    await gh.run(['pr', 'close', String(number), '--repo', repo])
  }

  const finishPresses = async (): Promise<PressOutcome[]> => (carried === undefined ? [] : carried.finish())

  return { mergeOption, mergeAtHead, landMerged, markReviewed, closePr, finishPresses }
}
