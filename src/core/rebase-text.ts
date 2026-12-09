// docketship#3456: the message a thread gets when its PR conflicts with its base and the thread ended waiting on the owner.
// Rebasing the thread's own branch, resolving the conflicts and `--force-with-lease` pushing need no question (the owner, 2026-11-13).
import { ownerName } from './owner.js'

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

/** docketship#5286: the message a PR row's thread gets when the ref it waits on has closed. */
export function closedRefText(ref: string): string {
  return `${ref} is closed. Your last reply waits on it. Read how it closed, then continue: bring this branch up to date with its base, finish what waited on ${ref}, and end the turn with a typed ending.`
}
