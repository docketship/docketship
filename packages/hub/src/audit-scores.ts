// docketship#407 (reqts/audit-scores.md, "Scores"): the nightly status review measures the four GitHub-sourced audit scores of each registry repo and writes them to the scorecard's day rows.
// `AuditGitHub` is the port the measurement reads through; `auditGitHub` implements it over `gh api` (REST, so the GraphQL budget the bridges hold is untouched), and a test passes a fake.
// A repo whose reads fail writes nothing for the night and is named in `failed`; the other repos still write.
import { z } from 'zod'
import { auditScores, CI_WINDOW_DAYS, type AuditItem, type AuditRun } from '../../../src/core/audit-scores.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { ScorecardStore } from '../../../src/ports/scorecard-store.ts'
import { errorMessage } from '../../../src/util/errors.ts'

export type { AuditItem, AuditRun }

export interface AuditGitHub {
  /** The finished workflow runs of pull requests that started on or after `since`. */
  prRuns(repo: string, since: Date): Promise<AuditRun[]>
  /** The finished workflow runs of the repo's default branch that started on or after `since`. */
  baseRuns(repo: string, since: Date): Promise<AuditRun[]>
  /** Every open issue and open pull request. */
  openItems(repo: string): Promise<AuditItem[]>
}

const RunLine = z.object({ workflow: z.string(), conclusion: z.string(), startedAt: z.string(), endedAt: z.string() })
const ItemLine = z.object({ number: z.number().int(), updatedAt: z.string() })

const RUN_JQ = '.workflow_runs[] | {workflow: .name, conclusion: .conclusion, startedAt: .run_started_at, endedAt: .updated_at}'
const ITEM_JQ = '.[] | {number: .number, updatedAt: .updated_at}'

/** One JSON object per output line, as `gh api --paginate --jq` prints them. */
const linesOf = <T>(stdout: string, schema: z.ZodType<T>): T[] =>
  stdout.split('\n').filter((line) => line.trim() !== '').map((line) => schema.parse(JSON.parse(line)))

/** `AuditGitHub` over `gh api`. A run still in progress has no conclusion and is not asked for (`status=completed`). */
export function auditGitHub(gh: Pick<GitHubPort, 'run'>): AuditGitHub {
  const api = async (repo: string, path: string, fields: readonly string[], jq: string): Promise<string> =>
    (await gh.run(['api', '-X', 'GET', '--paginate', path, ...fields.flatMap((field) => ['-f', field]), '--jq', jq], { repo })).stdout
  const runs = async (repo: string, since: Date, filter: readonly string[]): Promise<AuditRun[]> =>
    linesOf(await api(repo, `repos/${repo}/actions/runs`, ['status=completed', `created=>=${since.toISOString().slice(0, 10)}`, 'per_page=100', ...filter], RUN_JQ), RunLine)
  return {
    prRuns: (repo, since) => runs(repo, since, ['event=pull_request']),
    async baseRuns(repo, since) {
      const branch = (await gh.run(['api', `repos/${repo}`, '--jq', '.default_branch'], { repo })).stdout.trim()
      return runs(repo, since, [`branch=${branch}`])
    },
    // GitHub's issues endpoint lists open pull requests with the open issues.
    async openItems(repo) {
      return linesOf(await api(repo, `repos/${repo}/issues`, ['state=open', 'per_page=100'], ITEM_JQ), ItemLine)
    },
  }
}

export interface AuditScoreDeps {
  /** The registry repos. Names are lowercased and listed once. */
  repos: readonly string[]
  github: AuditGitHub
  store: Pick<ScorecardStore, 'putAudit'>
  now: () => Date
  warn: (message: string) => void
}

/** Measures every repo and writes its rows for today's UTC day, replacing the rows an earlier measurement of the day wrote. Returns the rows written and the repos whose reads failed. */
export async function measureAuditScores(deps: AuditScoreDeps): Promise<{ wrote: number; failed: string[] }> {
  const now = deps.now()
  const since = new Date(now.getTime() - CI_WINDOW_DAYS * 86_400_000)
  let wrote = 0
  const failed: string[] = []
  for (const repo of new Set(deps.repos.map((name) => name.toLowerCase()))) {
    try {
      const prRuns = await deps.github.prRuns(repo, since)
      // The default branch's runs only matter to a PR run that failed.
      const baseRuns = prRuns.some((run) => run.conclusion === 'failure') ? await deps.github.baseRuns(repo, since) : []
      const rows = auditScores({ repo, now, prRuns, baseRuns, items: await deps.github.openItems(repo) })
      for (const row of rows) deps.store.putAudit(row)
      wrote += rows.length
    } catch (error) {
      failed.push(repo)
      deps.warn(`hub audit scores: the read of ${repo} failed: ${errorMessage(error)}`)
    }
  }
  return { wrote, failed }
}
