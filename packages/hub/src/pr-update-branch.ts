// docketship#3844: the hub's update of a PR branch with its base, through the hub's gh runner. `expected_head_sha` makes GitHub refuse the update when the head moved since the hub read it.
import type { GitHubPort } from '../../../src/ports/types.ts'

export function prUpdateWith(gh: Pick<GitHubPort, 'run'>): { updateBranch(repo: string, number: number, expectedHeadSha: string): Promise<void> } {
  return {
    async updateBranch(repo, number, expectedHeadSha) {
      await gh.run(['api', '-X', 'PUT', `repos/${repo}/pulls/${number}/update-branch`, '-f', `expected_head_sha=${expectedHeadSha}`], { repo })
    },
  }
}
