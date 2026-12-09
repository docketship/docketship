// docketship#4856 (reqts/stuck-automation.md): the hub's GitHub reads and writes for stuck automation, for the launch class's rules (automation-launch-rules.ts `statusReruns`, `stuckCloses`). Every call goes through the hub's gh runner.
import { z } from 'zod'
import { ClosingRefSchema } from '../../../src/core/closing-refs.ts'
import type { LiveClose, LiveIssue } from '../../../src/launch/stuck-automation.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { commentsOfGhOutput, issueCommentsArgs, setStoryStatusAsync } from '../../../src/producer/picker/issue-marker-write.ts'

const CommitStatusSchema = z.object({ context: z.string(), target_url: z.string().nullable() })

/**
 * Reruns the GitHub Actions run each pending status of `headSha` links to, so the head sha stays (a new one would get its own Fix runs). GitHub lists a head's statuses newest first, so the first of a name
 * is the pending one. Throws, and reruns nothing, when any pending status links to no run of this repo: an outside app posted it, and no rerun here can update it.
 */
async function rerunStatusRuns(gh: Pick<GitHubPort, 'run'>, repo: string, headSha: string, names: readonly string[]): Promise<void> {
  const listed = await gh.run(['api', '--paginate', `repos/${repo}/commits/${headSha}/statuses`, '--jq', '.[] | {context, target_url}'], { repo })
  const statuses = listed.stdout.split('\n').filter((line) => line !== '').map((line) => CommitStatusSchema.parse(JSON.parse(line)))
  const runPath = `https://github.com/${repo}/actions/runs/`.toLowerCase()
  const runs = names.map((name) => {
    const url = statuses.find((status) => status.context === name)?.target_url ?? ''
    const id = url.toLowerCase().startsWith(runPath) ? /^\d+/.exec(url.slice(runPath.length))?.[0] : undefined
    if (id === undefined) throw new Error(`the pending status ${name} on ${headSha} of ${repo} links to no workflow run of the repo`)
    return id
  })
  for (const id of new Set(runs)) await gh.run(['run', 'rerun', id, '--repo', repo], { repo })
}

const LivePrSchema = z.object({ state: z.string(), headRefOid: z.string(), headRefName: z.string(), isDraft: z.boolean(), title: z.string(), body: z.string().nullable(), labels: z.array(z.object({ name: z.string() })), closingIssuesReferences: z.array(ClosingRefSchema.required({ repository: true })) })
const LiveIssueSchema = z.object({ title: z.string(), labels: z.array(z.string()), body: z.string().nullable() })
/** GitHub's files list stops here, so a PR that reaches it cannot clear a path hold. */
const FILE_LIST_CAP = 3000

export interface StuckWrites {
  /** The workflow runs that posted the pending statuses `names` run again ({@link rerunStatusRuns}). */
  rerunStatuses(repo: string, headSha: string, names: readonly string[]): Promise<void>
  /** A PR as GitHub holds it now, with every changed path, read before the hub closes it. */
  livePr(repo: string, prNumber: number): Promise<LiveClose['pr']>
  /** An issue's title, labels, body and comments now. */
  liveIssue(repo: string, number: number): Promise<LiveIssue>
  /** The commit a branch points at now. */
  branchTip(repo: string, branch: string): Promise<string>
  closePr(repo: string, prNumber: number, comment: string): Promise<void>
  readyStory(repo: string, number: number, reason: string): Promise<void>
}

/** docketship#5381: `writeGh` (the hub's `tokenWriteGh`) carries the ready-status write, so the status comment posts as the App; every other call runs on `gh`. */
export function stuckWritesWith(gh: Pick<GitHubPort, 'run'>, writeGh: Pick<GitHubPort, 'run'> = gh): StuckWrites {
  return {
    rerunStatuses: (repo, headSha, names) => rerunStatusRuns(gh, repo, headSha, names),
    async livePr(repo, prNumber) {
      const read = await gh.run(['pr', 'view', String(prNumber), '--repo', repo, '--json', 'state,headRefOid,headRefName,isDraft,title,body,labels,closingIssuesReferences'], { repo })
      const pr = LivePrSchema.parse(JSON.parse(read.stdout))
      const listed = await gh.run(['api', '--paginate', `repos/${repo}/pulls/${prNumber}/files`, '--jq', '.[].filename'], { repo })
      const files = listed.stdout.split('\n').filter((line) => line !== '')
      return { open: pr.state.toUpperCase() === 'OPEN', headSha: pr.headRefOid, headRef: pr.headRefName, isDraft: pr.isDraft, title: pr.title, body: pr.body ?? '', labels: pr.labels.map((label) => label.name), files, filesTruncated: files.length >= FILE_LIST_CAP, closes: pr.closingIssuesReferences.map((ref) => `${ref.repository.owner.login}/${ref.repository.name}#${ref.number}`) }
    },
    async liveIssue(repo, number) {
      const issue = LiveIssueSchema.parse(JSON.parse((await gh.run(['api', `repos/${repo}/issues/${number}`, '--jq', '{title, body, labels: [.labels[].name]}'], { repo })).stdout))
      const comments = commentsOfGhOutput((await gh.run(issueCommentsArgs(repo, number), { repo })).stdout)
      return { title: issue.title, labels: issue.labels, body: issue.body ?? '', comments: comments.map((comment) => comment.body) }
    },
    branchTip: async (repo, branch) => (await gh.run(['api', `repos/${repo}/git/ref/heads/${branch}`, '--jq', '.object.sha'], { repo })).stdout.trim(),
    closePr: async (repo, prNumber, comment) => void (await gh.run(['pr', 'close', String(prNumber), '--repo', repo, '--comment', comment], { repo })),
    readyStory: async (repo, number, reason) => void (await setStoryStatusAsync(repo, number, { status: 'ready', reason }, writeGh)),
  }
}
