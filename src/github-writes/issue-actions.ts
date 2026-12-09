// E308-314: a story is a GitHub issue. Closing or deleting one closes it. Approving one is a walkthrough thread (`createApprover` in launch/runners.ts), not a write here.
// Replaces ladder-write.ts and ladder-close.ts, which flipped a line in `docs/goals` and opened a PR for it.
import { parseIssueRef } from './issue-ref.js'
import { type GitHubPort } from '../ports/index.js'

export interface IssueActionInput {
  project: string
  id: string
  /** The story's issue URL (`ActionTarget.url`), ending `/issues/<n>`. */
  url?: string
}

/** Closes the story's issue: reason `completed` for `done`, `not planned` for `dropped`. */
export async function closeIssue(deps: { gh: Pick<GitHubPort, 'run'> }, option: IssueActionInput, toStatus: 'done' | 'dropped'): Promise<Record<string, never>> {
  const ref = parseIssueRef(option.url, option.id, 'closeIssue')
  await deps.gh.run(['issue', 'close', String(ref.number), '--repo', ref.repo, '--reason', toStatus === 'done' ? 'completed' : 'not planned'], { cwd: option.project })
  return {}
}
