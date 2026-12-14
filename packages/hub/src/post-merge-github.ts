// docketship#2314: the GitHub reads and the comments of a post-merge escalation.
import { z } from 'zod'
import { ClosingRefSchema, sameRepoNumbers } from '../../../src/core/closing-refs.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { LaunchRunnerOptions } from './automation-launch.ts'

const ViewSchema = z.object({ closingIssuesReferences: z.array(ClosingRefSchema).default([]) })
const BodySchema = z.object({ body: z.string().nullable() })
const CommentSchema = z.string()

export function createPostMergeGh(gh: Pick<GitHubPort, 'run'>): NonNullable<LaunchRunnerOptions['postMergeGh']> {
  return {
    comment: async (repo, pr, body) => void (await gh.run(['pr', 'comment', String(pr), '--repo', repo, '--body', body])),
    // docketship#4797: the issues route takes a story's number and a PR's, where `gh pr comment` takes a PR's only. The read keeps a retry from writing the note twice.
    noteOnce: async (repo, number, marker, body) => {
      const found = (await gh.run(['api', `repos/${repo}/issues/${number}/comments`, '--paginate', '--jq', '.[].body | @json'])).stdout
      if (found.split('\n').some((line) => line !== '' && CommentSchema.parse(JSON.parse(line)).includes(marker))) return
      await gh.run(['api', `repos/${repo}/issues/${number}/comments`, '-f', `body=${body}`])
    },
    // docketship#4377: a PR can close another repo's issue; `done-check` reads only this repo's.
    closingStories: async (repo, pr) => sameRepoNumbers(ViewSchema.parse(JSON.parse((await gh.run(['pr', 'view', String(pr), '--repo', repo, '--json', 'closingIssuesReferences'])).stdout)).closingIssuesReferences, repo),
    // docketship#167: the paths a merged PR changed, one per line (the files route lists up to 3000; a longer PR reads as its first 3000).
    changedPaths: async (repo, pr) => (await gh.run(['api', `repos/${repo}/pulls/${pr}/files`, '--paginate', '--jq', '.[].filename'])).stdout.split('\n').map((line) => line.trim()).filter((line) => line !== ''),
    // docketship#183: the commit's own time, so a story filed after a head commit is not dry-run at it.
    commitTime: async (repo, sha) => (await gh.run(['api', `repos/${repo}/commits/${sha}`, '--jq', '.commit.committer.date'])).stdout.trim(),
    // docketship#4778: the issues route answers for a PR's number too.
    body: async (repo, number) => BodySchema.parse(JSON.parse((await gh.run(['api', `repos/${repo}/issues/${number}`])).stdout)).body ?? '',
    // docketship#5182: the `moscow-review` status of a review thread the hub started.
    commitStatus: async (repo, sha, status) => void (await gh.run(['api', `repos/${repo}/statuses/${sha}`, '-f', `state=${status.state}`, '-f', `context=${status.context}`, '-f', `description=${status.description.slice(0, 140)}`])),
  }
}
