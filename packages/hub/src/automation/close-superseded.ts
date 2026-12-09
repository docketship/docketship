// docketship#4857: the live half of the `close-superseded` rule. `closeSupersededActions` (src/core/automation.ts) picks an open PR whose closing stories the snapshot reads closed as completed.
// The snapshot does not say what closed them, and it can lag, so this reads GitHub first: the PR is open, each story is closed as completed, and another merged PR closes each story.
// Any other answer throws, so the PR stays open and the `close-superseded` record holds the reason.
import type { AutomationAction } from '../../../../src/core/model.js'
import type { GitHubPort } from '../../../../src/ports/index.js'
import { mergedPrRefClosing } from '../closed-with-open-pr.js'

type CloseSuperseded = Extract<AutomationAction, { rule: 'close-superseded' }>

/** The comment that closes a superseded PR: each story with the merged PR that closes it, and how to undo the close. */
const supersededComment = (lines: readonly string[]): string =>
  ['docketship closed this PR as superseded: another merged PR closed every story it closes.', '', ...lines, '', 'The branch is kept. Reopening this PR undoes the close, and docketship will not close it again.'].join('\n')

export async function closeSupersededPr(gh: { read: Pick<GitHubPort, 'run'>; write: Pick<GitHubPort, 'run'> }, action: CloseSuperseded): Promise<void> {
  const { repo, number } = action.pr
  const read = async (args: string[], at: string): Promise<{ state?: unknown; stateReason?: unknown }> => JSON.parse((await gh.read.run(args, { repo: at })).stdout) as { state?: unknown; stateReason?: unknown }
  const pr = await read(['pr', 'view', String(number), '--repo', repo, '--json', 'state'], repo)
  if (pr.state !== 'OPEN') throw new Error(`#${number} is not open`)
  const lines: string[] = []
  for (const story of action.stories) {
    const [, storyRepo, storyNumber] = /^([^#]+)#(\d+)$/.exec(story) ?? []
    if (storyRepo === undefined || storyNumber === undefined) throw new Error(`cannot read story ${story}`)
    const issue = await read(['issue', 'view', storyNumber, '--repo', storyRepo, '--json', 'state,stateReason'], storyRepo)
    if (issue.state !== 'CLOSED' || issue.stateReason !== 'COMPLETED') throw new Error(`${story} is not closed as completed`)
    const merged = await mergedPrRefClosing(gh.read, storyRepo, Number(storyNumber))
    if (merged === null) throw new Error(`no merged PR closes ${story}`)
    lines.push(`- ${merged.repo}#${merged.number} merged and closes ${story}`)
  }
  await gh.write.run(['pr', 'close', String(number), '--repo', repo, '--comment', supersededComment(lines)])
}
