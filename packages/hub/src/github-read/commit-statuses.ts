// docketship#4029: the legacy commit statuses of one commit, listed beside its check runs by `docketship gh get <owner/repo> checks <n>`.
import { z } from 'zod'
import type { GitHubPort } from '../../../../src/ports/index.js'

/** One commit status context: GitHub's combined-status `statuses[]` entry cut to the fields a thread reads. `state` is `error`, `failure`, `pending` or `success`. */
export const CommitStatusSchema = z.object({
  context: z.string(),
  state: z.string(),
  description: z.string().nullable(),
  targetUrl: z.string().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
})
export type CommitStatus = z.infer<typeof CommitStatusSchema>

/** Prints one JSON object per status, so `gh api --paginate` joins pages as lines and not as concatenated documents. */
const COMMIT_STATUSES_JQ = '.statuses[] | {context, state, description, targetUrl: .target_url, createdAt: .created_at, updatedAt: .updated_at}'

/** Reads the newest status of each context on `sha` (the combined-status endpoint) through `gh`, which the hub binds to the repo's App installation token. */
export async function readCommitStatuses(gh: Pick<GitHubPort, 'run'>, repo: string, sha: string): Promise<CommitStatus[]> {
  const raw = (await gh.run(['api', '--paginate', `repos/${repo}/commits/${sha}/status?per_page=100`, '--jq', COMMIT_STATUSES_JQ], { repo })).stdout
  return raw
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => CommitStatusSchema.parse(JSON.parse(line)))
}
