// #313 Release, Undefer and Reopen (reqts/row-lifecycle.md §5.1): one GitHub write each. The status write mirrors `activateOption`:
// the `active` status with a fresh `confirmedAt`, written to the story's status comment (#897: never the issue body).
import { parseIssueRef } from './issue-ref.js'
import type { GitHubPort } from '../ports/index.js'
import type { ActionTarget } from '../../packages/hub/src/rows/action-target.js'
import { setStoryStatusAsync } from '../producer/picker/issue-marker-write.js'

export interface StoryWriteDeps {
  gh: Pick<GitHubPort, 'run'>
  now: () => Date
}

type IssueOption = Pick<ActionTarget, 'id' | 'url' | 'project'>

/** Writes the `active` status with a fresh `confirmedAt`, which also drops a `blocked` reason, a `deferred` until date, or a `done` status. */
async function writeActiveMarker(deps: StoryWriteDeps, ref: { repo: string; number: number }, cwd: string): Promise<void> {
  const confirmedAt = deps.now().toISOString().replace(/\.\d{3}Z$/, 'Z')
  await setStoryStatusAsync(ref.repo, ref.number, { status: 'active', confirmedAt }, { run: (args) => deps.gh.run(args, { cwd }) })
}

/** Release: a story held by the `on-hold` label loses the label; one held by a marker gets the `active` marker. */
export async function releaseStory(deps: StoryWriteDeps, option: IssueOption, why: 'on-hold-label' | 'marker'): Promise<void> {
  const ref = parseIssueRef(option.url, option.id, 'releaseStory')
  if (why === 'on-hold-label') {
    await deps.gh.run(['api', `repos/${ref.repo}/issues/${ref.number}/labels/on-hold`, '-X', 'DELETE'], { cwd: option.project })
    return
  }
  await writeActiveMarker(deps, ref, option.project)
}

/** Undefer: a `deferred` marker becomes `active`. */
export async function undeferStory(deps: StoryWriteDeps, option: IssueOption): Promise<void> {
  await writeActiveMarker(deps, parseIssueRef(option.url, option.id, 'undeferStory'), option.project)
}

/** Reopen: the closed issue is reopened, then the marker is written `active`. A failure between the two leaves an open issue with its old marker, which a retry repairs. */
export async function reopenStory(deps: StoryWriteDeps, option: IssueOption): Promise<void> {
  const ref = parseIssueRef(option.url, option.id, 'reopenStory')
  await deps.gh.run(['issue', 'reopen', String(ref.number), '--repo', ref.repo], { cwd: option.project })
  await writeActiveMarker(deps, ref, option.project)
}
