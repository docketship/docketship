// docketship#3456: the message a thread gets when its PR conflicts with its base and the thread ended waiting on the owner.
// Rebasing the thread's own branch, resolving the conflicts and `--force-with-lease` pushing need no question (the owner, 2026-11-13).
import type { RowState } from './model.js'
import { ownerName } from './owner.js'

type RedWhy = Extract<RowState['facts'], { kind: 'red' }>['why'][number]

const RED_FIX_WORDS: Record<RedWhy, { is: string; step: string }> = {
  checks: { is: 'has red checks', step: 'Fix the red checks.' },
  'stale-status': { is: 'has a status check stuck pending', step: 'Get the stuck status check to report.' },
  conflict: { is: 'has a merge conflict', step: 'Rebase it on the base branch, resolve the conflicts so both sides keep their behavior, and push with --force-with-lease.' },
  'changes-requested': { is: 'has a review asking for changes', step: 'Make the changes the review asks for.' },
  'queue-ejected': { is: 'was removed from the merge queue', step: 'Fix what got it removed from the merge queue.' },
  'batch-failed': { is: 'failed the batch run', step: 'Fix what failed the batch run: its checks passed alone, and failed once merged with the PRs ahead of it in the batch.' },
}

export function rebaseText(base: string): string {
  return [
    `The PR conflicts with ${base}. Rebase this branch onto origin/${base} and resolve the conflicts so both sides' behavior survives, then push with \`git push --force-with-lease\`. Rebasing, resolving and pushing need no question.`,
    `If a resolution would drop one side's behavior, write both versions under \`## Parked\` in the story's issue instead. Never force-push develop or main.`,
    `Wait for CI to go green on the new head, fix any red check, then ask ${ownerName()} to merge again.`,
  ].join(' ')
}

/** The same message for a thread that ended on a merge-hold ask: the hold stays, and only the owner merges. */
export function rebaseHeldText(base: string): string {
  return `${rebaseText(base)} The merge hold stays in force: do not merge this PR yourself, even once CI is green.`
}

/** The message a PR thread gets when it ended waiting on the owner while the PR has fixable red checks, a stuck status, a queue ejection or a batch failure. */
export function redFixText(why: readonly RedWhy[], failing: ReadonlyArray<{ name: string }> = []): string {
  const reasons = why.map((w) => `${RED_FIX_WORDS[w].is}${w === 'checks' && failing.length > 0 ? ` (${failing.map((f) => f.name).join(', ')})` : ''}`).join(' and ')
  return `The PR ${reasons}. ${why.map((w) => RED_FIX_WORDS[w].step).join(' ')} Push, wait for the checks to pass, then ask ${ownerName()} to merge again.`
}

/** docketship#5286: the message a PR row's thread gets when the ref it waits on has closed. */
export function closedRefText(ref: string): string {
  return `${ref} is closed. Your last reply waits on it. Read how it closed, then continue: bring this branch up to date with its base, finish what waited on ${ref}, and end the turn with a typed ending.`
}
