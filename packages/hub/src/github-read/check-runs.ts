// docketship#4014: the check runs of one commit, as `docketship gh get <owner/repo> checks <n>` lists them.
import { z } from 'zod'
import type { GitHubPort } from '../../../../src/ports/index.js'

/** One check run of a commit: GitHub's `check_runs[]` entry cut to the fields a thread reads. `conclusion` is null until the run completes. */
export const CheckRunSchema = z.object({
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  detailsUrl: z.string().nullable(),
})
export type CheckRun = z.infer<typeof CheckRunSchema>

/** Prints one JSON object per check run, so `gh api --paginate` joins pages as lines and not as concatenated documents. */
const CHECK_RUNS_JQ = '.check_runs[] | {name, status, conclusion, startedAt: .started_at, completedAt: .completed_at, detailsUrl: .details_url}'

/** Reads the newest run of each check on `sha` (the API's default `filter=latest`) through `gh`, which the hub binds to the repo's App installation token. */
export async function readCheckRuns(gh: Pick<GitHubPort, 'run'>, repo: string, sha: string): Promise<CheckRun[]> {
  const raw = (await gh.run(['api', '--paginate', `repos/${repo}/commits/${sha}/check-runs?per_page=100`, '--jq', CHECK_RUNS_JQ], { repo })).stdout
  return raw
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => CheckRunSchema.parse(JSON.parse(line)))
}
