// docketship#2256: the pure parts of the message class (goal, nudge, wake, stop-wakes, the hand rules, settle-undelivered) that the hub's runner (packages/hub/src/automation-message.ts) runs.
import type { AutomationAction, PrSnapshot } from './model.js'

/** #896: whether two due actions are the same one: same rule and thread, and the same message, PR or checks value the rule's cap counts on. */
export function sameAction(a: AutomationAction, b: AutomationAction): boolean {
  if (a.rule === 'auto-merge' || b.rule === 'auto-merge' || a.rule === 'close-claimed' || b.rule === 'close-claimed' || a.rule === 'close-epic' || b.rule === 'close-epic' || a.rule === 'close-superseded' || b.rule === 'close-superseded' || a.rule === 'reviewer-nudge' || b.rule === 'reviewer-nudge' || a.rule === 'approval-nudge' || b.rule === 'approval-nudge') return false
  if (a.rule !== b.rule || a.threadId !== b.threadId) return false
  switch (a.rule) {
    case 'goal':
      return b.rule === 'goal' && a.messageId === b.messageId
    case 'nudge':
      return b.rule === 'nudge' && a.messageId === b.messageId
    case 'wake':
      return b.rule === 'wake' && a.value === b.value && a.recoveryHead === b.recoveryHead
    case 'stop-wakes':
      return b.rule === 'stop-wakes' && a.pr.repo.toLowerCase() === b.pr.repo.toLowerCase() && a.pr.number === b.pr.number
    case 'settle-stalled':
      return b.rule === 'settle-stalled' && a.messageId === b.messageId && a.ordinal === b.ordinal && a.subject === b.subject
    default:
      return true
  }
}

/** BRIEF-7: the change worth a wake, or `null`. Checks finishing (`pending` to `success`/`failure`) or the PR turning `CONFLICTING`. */
export function wakeEvent(before: string, after: string): string | null {
  const [beforeChecks, beforeMergeable] = before.split('|')
  const [afterChecks, afterMergeable] = after.split('|')
  if (beforeMergeable !== 'CONFLICTING' && afterMergeable === 'CONFLICTING') return 'the PR conflicts with its base branch'
  if (beforeChecks === 'pending' && (afterChecks === 'success' || afterChecks === 'failure')) return `checks finished: ${afterChecks}`
  return null
}

/**
 * #1268: which of the checks outside `handActions` leaves a hand thread's settle unsent; null when none does. `scheduled` is whether a scheduled task is bound to the thread (null: the task list could not be read),
 * `requestPending` whether a runtime request is pending or the request list could not be read, `foreign` whether the thread belongs to another machine's bridge. The skip detail names the check.
 */
export function handGuardReason(input: { scheduled: boolean | null; requestPending: boolean; foreign: boolean }): string | null {
  if (input.scheduled === null) return 'scheduled tasks could not be read, so a bound wake cannot be ruled out'
  if (input.scheduled) return 'a scheduled task is bound to the thread'
  if (input.requestPending) return 'a runtime request is pending, or the request list could not be read'
  if (input.foreign) return "a remote environment's thread this bridge did not launch"
  return null
}

/** #1336: the wait after a failed PR-state read of the stop-wakes rule: a minute doubling per earlier failure, at most half an hour. */
export const prReadBackoffMs = (failures: number): number => Math.min(60_000 * 2 ** Math.min(failures, 5), 30 * 60_000)

/**
 * docketship#4457: the notes of a `stop-wakes` reply that name a failed check-back list or delete (`packages/agent/src/commands.ts`, `case 'stop-wakes'`). The agent answers success with these in `notes`;
 * a check-back left undeleted wakes a thread that is done, so the hub treats them as a failed send. A failed PR watch stop is not one of them: T3 stops a watch when its PR closes.
 */
export const stopWakesFailures = (notes: readonly string[]): string[] => notes.filter((n) => n.startsWith('check-back list failed') || n.startsWith('check-back delete failed'))

/** The story a settle-undelivered returns to ready: the wake's own story, else the one story the PR closes, else the wake's subject. */
export function undeliveredSubject(wake: { subject: string; pr: { repo: string; number: number } }, prs: ReadonlyArray<Pick<PrSnapshot, 'repo' | 'number' | 'closes'>>): string {
  if (wake.subject.startsWith('story:')) return wake.subject
  const closing = prs.find((p) => p.repo.toLowerCase() === wake.pr.repo.toLowerCase() && p.number === wake.pr.number)?.closes ?? []
  return closing.length === 1 ? closing[0]! : wake.subject
}

/**
 * #2256: which process runs the stale-checks recovery wake. Its read is a github-class rule and its send is a message-class effect, so the hub runs it only while it holds both leases
 * (the github runner's `recoverStaleChecks` input, called with `holdsMessage`); in every other combination the bridge runs it. Exactly one process runs it in all four.
 */
export const staleRecoveryRunner = (hubOwns: { github: boolean; message: boolean }): 'hub' | 'bridge' => (hubOwns.github && hubOwns.message ? 'hub' : 'bridge')
