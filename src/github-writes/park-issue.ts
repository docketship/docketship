// docketship#4318: the GitHub writes of a park. The question goes into the issue body before the `needs-decision` label goes on, so no card shows the label with no question.
import { z } from 'zod'
import { addParkedQuestion, type ParkQuestion } from '../core/park-question.js'
import type { GitHubPort } from '../ports/index.js'
import { ensureLabels } from './ensure-labels.js'

type ParkGh = Pick<GitHubPort, 'run'>

const IssueBodySchema = z.object({ body: z.string().nullable() })
const CommentLineSchema = z.object({ id: z.number().int(), body: z.string().nullable() })

/** Reads the live body and writes what `change` answers; null writes nothing. Returns whether it wrote. */
export async function rewriteIssueBody(gh: ParkGh, repo: string, number: number, change: (body: string) => string | null): Promise<boolean> {
  const read = IssueBodySchema.parse(JSON.parse((await gh.run(['api', `repos/${repo}/issues/${number}`], { repo })).stdout))
  const body = change(read.body ?? '')
  if (body === null) return false
  await gh.run(['api', `repos/${repo}/issues/${number}`, '-X', 'PATCH', '-f', `body=${body}`], { repo })
  return true
}

/** Reads every comment of the issue and edits each one `change` answers a new text for; null leaves a comment as it is. Returns how many it edited. */
export async function rewriteIssueComments(gh: ParkGh, repo: string, number: number, change: (body: string) => string | null): Promise<number> {
  const { stdout } = await gh.run(['api', '--paginate', `repos/${repo}/issues/${number}/comments`, '--jq', '.[] | {id, body}'], { repo })
  let edited = 0
  for (const line of stdout.split('\n').filter((l) => l.trim() !== '')) {
    const comment = CommentLineSchema.parse(JSON.parse(line))
    const body = change(comment.body ?? '')
    if (body === null) continue
    await gh.run(['api', `repos/${repo}/issues/comments/${comment.id}`, '-X', 'PATCH', '-f', `body=${body}`], { repo })
    edited += 1
  }
  return edited
}

export const writeParkedQuestion = (gh: ParkGh, repo: string, number: number, question: ParkQuestion): Promise<boolean> =>
  rewriteIssueBody(gh, repo, number, (body) => addParkedQuestion(body, question))

export async function addDecisionLabel(gh: ParkGh, repo: string, number: number): Promise<void> {
  // The label is the hold: an ensure that fails (a read error) must not keep it off, and the add below reports its own error when the label is really missing.
  await ensureLabels(gh, repo, ['needs-decision'], { repo }).catch(() => undefined)
  await gh.run(['api', `repos/${repo}/issues/${number}/labels`, '-X', 'POST', '-f', 'labels[]=needs-decision'], { repo })
}

/**
 * The question, then the label. A failed question write is tried once more: on a story whose older questions are all answered, label sync drops a label with no new
 * open question. A second failure still labels, since the label is the hold, and reaches the caller.
 */
export async function parkIssue(gh: ParkGh, repo: string, number: number, question: ParkQuestion): Promise<void> {
  try {
    await writeParkedQuestion(gh, repo, number, question).catch(() => writeParkedQuestion(gh, repo, number, question))
  } finally {
    await addDecisionLabel(gh, repo, number)
  }
}
