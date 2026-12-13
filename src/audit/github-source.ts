// docketship#824: open PRs and labelled open issues of one repo through the `gh` seam.
import { isFailedConclusion, rollupVerdict } from '../core/checks.js'
import type { Checks } from '../core/model.js'
import type { GitHubPort } from '../ports/index.js'
import { withRenameSources } from '../github-writes/pr-rename-sources.js'
import type { MergedPr } from '../verify/daily.js'
import type { AuditIssue, AuditPr, AuditWindow } from './types.js'

import { errorMessage } from '../util/errors.js'
interface RollupNode { name?: string; context?: string; status?: string; conclusion?: string; state?: string; startedAt?: string; completedAt?: string }
interface GhPr {
  number: number; url: string; title: string; isDraft: boolean; mergeable: string; reviewDecision: string; headRefName: string; baseRefName: string; headRefOid: string
  labels: Array<{ name: string }>; createdAt: string; body: string; files: Array<{ path: string; changeType?: string }>; commits: Array<{ committedDate: string }>; statusCheckRollup: RollupNode[]
}

/** `gh pr view --json files` and one REST files page list at most this many paths. */
const FILE_LIMIT = 100
/** The REST files list stops at this many paths, so a list this long may leave files out. */
const REST_FILE_CAP = 3000

/**
 * docketship#4334: the paths of every changed file of PR `number`, through the REST files list. `--paginate` reads each page, so a 107-file PR lists 107 paths.
 * A failed read returns the `fallback` paths with `complete: false`, so the PR keeps reading as truncated.
 */
async function allFilePaths(repo: string, number: number, fallback: string[], gh: Pick<GitHubPort, 'run'>): Promise<{ paths: string[]; complete: boolean }> {
  try {
    const out = (await gh.run(['api', '--paginate', `repos/${repo}/pulls/${number}/files`, '--jq', '.[].filename'], { repo })).stdout
    const paths = out.split('\n').filter((line) => line !== '')
    return paths.length >= fallback.length ? { paths, complete: paths.length < REST_FILE_CAP } : { paths: fallback, complete: false }
  } catch {
    return { paths: fallback, complete: false }
  }
}

/** Collapses the check rollup into one verdict and the names of the checks that failed. */
export function checksOf(rollup: readonly RollupNode[]): { checks: Checks; failing: string[] } {
  const failing = rollup.filter((n) => isFailedConclusion(n.conclusion ?? n.state)).map((n) => n.name ?? n.context ?? '')
  return { checks: rollupVerdict(rollup), failing }
}

/**
 * docketship#1459: the pending commit statuses a pending rollup waits on, as `src/producer/pr-graph/fetch.ts` reads them for the picker. Every unfinished node
 * must be a PENDING status with a `startedAt` (gh's name for the context's `createdAt`); a running check run reports on its own, and an EXPECTED status has no start.
 */
export function pendingStatusOf(rollup: readonly RollupNode[]): { name: string; since: string } | undefined {
  const open = rollup.filter((n) => (n.status !== undefined && n.status !== 'COMPLETED') || n.state === 'PENDING' || n.state === 'EXPECTED')
  const pending = open.flatMap((n) => (n.context !== undefined && n.state === 'PENDING' && n.status === undefined && n.startedAt ? [{ name: n.context, startedAt: n.startedAt }] : []))
  if (pending.length === 0 || pending.length !== open.length) return undefined
  return { name: pending.map((s) => s.name).join(', '), since: pending.map((s) => s.startedAt).reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a)) }
}

const MIN_PAGE = 10

/** GitHub answers 502 or 504 to a large page on a busy repo (docketship#825); the list retries at half the size. */
async function listOpenPrs(repo: string, fields: string, gh: Pick<GitHubPort, 'run'>): Promise<Array<Omit<GhPr, 'files' | 'commits'>>> {
  for (let limit = 100; ; limit = Math.floor(limit / 2)) {
    try {
      return JSON.parse((await gh.run(['pr', 'list', '--repo', repo, '--state', 'open', '--limit', String(limit), '--json', fields], { repo })).stdout) as Array<Omit<GhPr, 'files' | 'commits'>>
    } catch (error) {
      const retryable = error instanceof SyntaxError || /\b50[234]\b|node limit|exceeds the maximum/i.test(errorMessage(error))
      if (limit / 2 < MIN_PAGE || !retryable) throw error
    }
  }
}

const withPendingStatus = (rollup: readonly RollupNode[]): { pendingStatus?: { name: string; since: string } } => {
  const pendingStatus = pendingStatusOf(rollup)
  return pendingStatus === undefined ? {} : { pendingStatus }
}

/**
 * One light list, then `gh pr view` for the files and commits of each PR that is green or red: a list that asks for files and commits of 50 PRs
 * exceeds GitHub's 500,000-node limit on a repo such as a repo with thousands of PRs. A draft or a pending PR keeps empty files and a `lastPushAt` of its creation date; a PR pending on a stale commit status reads red-stale from that date (#1459).
 */
export async function readOpenPrs(repo: string, gh: Pick<GitHubPort, 'run'>): Promise<AuditPr[]> {
  const fields = 'number,url,title,isDraft,mergeable,reviewDecision,headRefName,baseRefName,headRefOid,labels,createdAt,body,statusCheckRollup'
  const prs = await listOpenPrs(repo, fields, gh)
  const out: AuditPr[] = []
  for (const pr of prs) {
    const { checks, failing } = checksOf(pr.statusCheckRollup ?? [])
    let files: string[] = []
    let filesTruncated = false
    let commits: Array<{ committedDate: string }> = []
    if (!pr.isDraft && (checks === 'success' || checks === 'failure')) {
      const detail = JSON.parse((await gh.run(['pr', 'view', String(pr.number), '--repo', repo, '--json', 'files,commits'], { repo })).stdout) as Pick<GhPr, 'files' | 'commits'>
      files = (detail.files ?? []).map((f) => f.path)
      // docketship#4878: `gh pr view` lists a rename by its new path; a list that stops at 100 cannot say which of its files are renames, so that read asks REST for the old paths too.
      let renames: number | null = (detail.files ?? []).filter((f) => f.changeType === 'RENAMED').length
      if (files.length >= FILE_LIMIT) {
        const all = await allFilePaths(repo, pr.number, files, gh)
        files = all.paths
        filesTruncated = !all.complete
        renames = null
      }
      const withOld = await withRenameSources(repo, pr.number, files, renames, gh)
      files = withOld.paths
      filesTruncated = filesTruncated || !withOld.complete
      commits = detail.commits ?? []
    }
    const mergeable = pr.mergeable === 'MERGEABLE' || pr.mergeable === 'CONFLICTING' ? pr.mergeable : 'UNKNOWN'
    const review = pr.reviewDecision === 'APPROVED' || pr.reviewDecision === 'CHANGES_REQUESTED' || pr.reviewDecision === 'REVIEW_REQUIRED' ? pr.reviewDecision : null
    out.push({
      number: pr.number, url: pr.url, title: pr.title, isDraft: pr.isDraft, mergeable, reviewDecision: review, headRef: pr.headRefName, baseRef: pr.baseRefName, headSha: pr.headRefOid,
      labels: (pr.labels ?? []).map((l) => l.name), createdAt: pr.createdAt, body: pr.body ?? '', files, filesTruncated,
      lastPushAt: commits.at(-1)?.committedDate ?? pr.createdAt, checks, failing,
      ...(checks === 'pending' ? withPendingStatus(pr.statusCheckRollup ?? []) : {}),
    })
  }
  return out
}

interface GhIssue { number: number; labels: Array<{ name: string }>; body: string; updatedAt: string; comments: Array<{ body: string }> }

/** Open issues that carry `needs-decision` or `agent-in-progress`, the two labels the stale-label measure reads. */
export async function readLabelledIssues(repo: string, gh: Pick<GitHubPort, 'run'>): Promise<AuditIssue[]> {
  const byNumber = new Map<number, AuditIssue>()
  for (const label of ['needs-decision', 'agent-in-progress']) {
    const issues = JSON.parse((await gh.run(['issue', 'list', '--repo', repo, '--state', 'open', '--label', label, '--limit', '200', '--json', 'number,labels,body,updatedAt,comments'], { repo })).stdout) as GhIssue[]
    for (const i of issues) byNumber.set(i.number, { number: i.number, labels: (i.labels ?? []).map((l) => l.name), body: i.body ?? '', comments: (i.comments ?? []).map((c) => c.body), updatedAt: i.updatedAt })
  }
  return [...byNumber.values()]
}

const MERGED_LOOKBACK_MS = 7 * 24 * 60 * 60_000
const MERGED_LIMIT = 300

/** #951: PRs merged from 7 days before the window to its end, for the escaped-defect measure: a fix PR and the story PR it names. */
export async function readMergedPrs(repo: string, window: AuditWindow, gh: Pick<GitHubPort, 'run'>): Promise<MergedPr[]> {
  const from = new Date(Date.parse(window.since) - MERGED_LOOKBACK_MS).toISOString().slice(0, 10)
  const prs = JSON.parse((await gh.run(['pr', 'list', '--repo', repo, '--state', 'merged', '--search', `merged:>=${from}`, '--limit', String(MERGED_LIMIT), '--json', 'number,title,body,mergedAt'], { repo })).stdout) as Array<Partial<MergedPr>>
  return prs.flatMap((pr) => (pr.number === undefined || pr.mergedAt === undefined || pr.mergedAt >= window.until ? [] : [{ number: pr.number, title: pr.title ?? '', body: pr.body ?? '', mergedAt: pr.mergedAt }]))
}
