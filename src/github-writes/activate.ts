import { parseIssueRef } from './issue-ref.js'
import type { GitHubPort } from '../ports/index.js'
import type { ActionTarget } from '../../packages/hub/src/rows/action-target.js'
import { setStoryStatusAsync } from '../producer/picker/issue-marker-write.js'

export interface ActivateDeps {
  gh: Pick<GitHubPort, 'run'>
  now: () => Date
}

/**
 * INBOX-166: moves a proposed epic to `active`. The `proposed` label goes first, then the `active` status comment with a
 * fresh `confirmedAt`. A failure between the two leaves an epic that already reads `active` (no label, no `proposed`
 * status) with its old clock, so a retry repairs it.
 */
export async function activateOption(deps: ActivateDeps, option: Pick<ActionTarget, 'id' | 'url' | 'project'>): Promise<void> {
  const ref = parseIssueRef(option.url, option.id, 'activateOption')
  await deps.gh.run(['issue', 'edit', String(ref.number), '--repo', ref.repo, '--remove-label', 'proposed'], { cwd: option.project })
  const confirmedAt = deps.now().toISOString().replace(/\.\d{3}Z$/, 'Z')
  await setStoryStatusAsync(ref.repo, ref.number, { status: 'active', confirmedAt }, { run: (args) => deps.gh.run(args, { cwd: option.project }) })
}
