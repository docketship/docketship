// The done lines of a hub action press, as the cards in `/needs`, `/`, `/settings` and `/priority` word them. The v1 pending spinner and Retry line (`useActionRunner`, `ActionButton`) left with `needs-page.tsx`.

const DONE: Record<string, string> = {
  reply: 'Sent to the thread',
  'comment-line': 'Sent to the thread',
  'answer-with-text': 'Answer sent to the thread',
  'thread-on-this': 'Thread started',
  answer: 'Answer thread started in T3: open it to answer its questions',
  review: 'Review thread started',
  verify: 'Verify thread started',
  resume: 'Resume sent to the thread',
  'start-new': 'New thread started',
  settle: 'Settled',
  release: 'Hold released',
  merge: 'Merged',
  'merge-now': 'Merged',
  close: 'Closed',
  'close-pr': 'Closed the PR',
  'rerun-checks': 'Checks re-run',
  'mark-reviewed': 'Marked reviewed',
  approve: 'Approved',
  retry: 'Retrying the thread',
  undefer: 'Back in play',
  stop: 'Thread stopped',
  'resolve-conflict': 'Conflict-resolution thread started',
  dismiss: 'Dismissed',
  restore: 'Worktree restored',
  retire: 'Thread retired',
  start: 'Thread started',
  'start-now': 'Thread started',
  'start-attempts': 'Attempt threads started',
  'keep-attempt': 'Attempt kept',
  define: 'Define thread started',
  repro: 'Repro thread started',
  unblock: 'Unblock thread started',
  fix: 'Fix thread started',
  discuss: 'Discussion opened',
  activate: 'Marked active',
  reopen: 'Reopened',
  snooze: 'Snoozed',
  unsnooze: 'Back in play',
  'accept-item': 'Item accepted',
  'file-follow-up': 'Follow-up filed',
  'answer-input': 'Answer sent',
  flag: 'Flagged',
  bind: 'Thread bound to the story',
  cancel: 'Cancelled',
  'move-to-top': 'Moved to the top',
  'turn-on': 'Turned on',
  promote: 'Promoted to a rule',
  'retire-lesson': 'Lesson retired',
}
/** docketship#5024: a button whose label names what it does says so in its done line; `reply` alone would read "Sent to the thread" for both. */
const DONE_BY_LABEL: Record<string, string> = {
  'Second look': 'Second look sent',
  Discuss: 'Discussion opened',
}
/** docketship#5139: the done line of a Merge press that only updated the branch (the hub's `x-merge-updating`, read by `hub-writes.ts`); null for any other answer. */
export const updatingText = (answer: unknown): string | null =>
  typeof answer === 'object' && answer !== null && 'result' in answer && typeof answer.result === 'object' && answer.result !== null && 'updating' in answer.result && answer.result.updating === true
    ? 'Updating the branch; it merges when its checks pass'
    : null
/** The success line for an op: what the press did, in the past tense. `label` is the button's word, used for an op with no entry. */
export const doneText = (op: string, label?: string): string => (label === undefined ? undefined : DONE_BY_LABEL[label]) ?? DONE[op] ?? (label === undefined ? `${op} done` : `${label}: done`)

