// docketship#1405: one record per `ActionOp` for the fields the core and the bridge read. The page's words, tips, icons and
// classes sit in `ACTION_UI` (src/page/action-ui.ts); a new action adds one entry to each record and its handler.
// Type imports only: this module loads in the page bundle, which `src/core/model.ts` (it loads zod) must not reach through here.
import type { ActionGroup, ActionOp } from './model.js'

/** The effect an op has. Ops with one effect share an icon; ops with different effects never do (reqts/row-actions-ux.md §2). */
type ActionEffect =
  | 'repro-thread' | 'start-work' | 'retry-launch' | 'answer' | 'review-thread' | 'write-field' | 'verify-epic' | 'unblock' | 'fix-work' | 'open-thread-work' | 'discuss-thread'
  | 'message-thread' | 'comment-line' | 'keep-attempt' | 'settle-thread' | 'stop-run' | 'dismiss-failure' | 'restore-worktree' | 'retire-thread' | 'approve' | 'activate' | 'release-hold' | 'undefer' | 'reopen'
  | 'close-issue' | 'snooze' | 'unsnooze' | 'mark-reviewed' | 'close-pr' | 'rerun-checks' | 'merge' | 'accept-item' | 'file-follow-up' | 'answer-owner-input' | 'flag-card' | 'bind-thread' | 'cancel-queued' | 'start-past-cap' | 'reorder-queue' | 'turn-on-repo' | 'promote-lesson' | 'retire-lesson' | 'navigate'

/** How a press of the op shows its progress (spec §3): a thread launch hands off, a write holds in place, a link has none. */
type PendingPattern = 'background' | 'foreground' | 'link'

interface ActionSpec {
  /** The menu group. Static: Close sits in Manage even on the row where it is the primary. */
  group: ActionGroup
  effect: ActionEffect
  pending: PendingPattern
  /** True for an op that starts a thread, so a click sends the saved model and runtime too. */
  launch: boolean
  /** TEAM-4 (#45): the lowest viewer role the op accepts, and the op's name in the refusal. Absent: open to every viewer. */
  role?: { min: 'member' | 'maintainer'; label: string }
}

export const ACTION_SPEC = {
  open: { group: 'thread', effect: 'navigate', pending: 'link', launch: false },
  'open-pr': { group: 'goto', effect: 'navigate', pending: 'link', launch: false },
  'open-blocker': { group: 'goto', effect: 'navigate', pending: 'link', launch: false },
  'open-issue': { group: 'goto', effect: 'navigate', pending: 'link', launch: false },
  'open-epic': { group: 'goto', effect: 'navigate', pending: 'link', launch: false },
  // docketship#425: a pushed branch's page on GitHub.
  'open-branch': { group: 'goto', effect: 'navigate', pending: 'link', launch: false },
  stop: { group: 'thread', effect: 'stop-run', pending: 'foreground', launch: false },
  reply: { group: 'thread', effect: 'message-thread', pending: 'foreground', launch: false },
  // docketship#3456: the canned rebase-and-resolve instruction, so a conflicting PR's owner sends it without typing it.
  'resolve-conflict': { group: 'thread', effect: 'message-thread', pending: 'foreground', launch: false },
  'comment-line': { group: 'thread', effect: 'comment-line', pending: 'foreground', launch: false },
  resume: { group: 'thread', effect: 'message-thread', pending: 'foreground', launch: false },
  settle: { group: 'thread', effect: 'settle-thread', pending: 'foreground', launch: false },
  retry: { group: 'state', effect: 'retry-launch', pending: 'background', launch: true },
  dismiss: { group: 'state', effect: 'dismiss-failure', pending: 'foreground', launch: false },
  restore: { group: 'state', effect: 'restore-worktree', pending: 'foreground', launch: false },
  retire: { group: 'state', effect: 'retire-thread', pending: 'foreground', launch: false },
  start: { group: 'state', effect: 'start-work', pending: 'background', launch: true },
  'start-new': { group: 'state', effect: 'start-work', pending: 'background', launch: true },
  // docketship#4105: not a launch op: its body is strict (models, environmentId, runtimeMode, requestId), so a click sends neither the header's model nor `ackEarly`.
  'start-attempts': { group: 'state', effect: 'start-work', pending: 'background', launch: false },
  // docketship#4103: a verb with an index (the compare table sends it); the story row lists it only as the Retry of a settle a kept group still owes.
  'keep-attempt': { group: 'state', effect: 'keep-attempt', pending: 'foreground', launch: false, role: { min: 'maintainer', label: 'Keep this one' } },
  'start-now': { group: 'state', effect: 'start-past-cap', pending: 'background', launch: true },
  answer: { group: 'state', effect: 'answer', pending: 'background', launch: true },
  'answer-with-text': { group: 'state', effect: 'answer', pending: 'background', launch: true },
  review: { group: 'state', effect: 'review-thread', pending: 'background', launch: true },
  define: { group: 'state', effect: 'write-field', pending: 'background', launch: true },
  repro: { group: 'state', effect: 'repro-thread', pending: 'background', launch: true },
  verify: { group: 'state', effect: 'verify-epic', pending: 'background', launch: true },
  unblock: { group: 'state', effect: 'unblock', pending: 'background', launch: true },
  fix: { group: 'state', effect: 'fix-work', pending: 'background', launch: true, role: { min: 'member', label: 'Fix' } },
  'thread-on-this': { group: 'thread', effect: 'open-thread-work', pending: 'background', launch: true },
  discuss: { group: 'thread', effect: 'discuss-thread', pending: 'background', launch: true },
  approve: { group: 'state', effect: 'approve', pending: 'background', launch: true },
  activate: { group: 'state', effect: 'activate', pending: 'foreground', launch: false },
  release: { group: 'state', effect: 'release-hold', pending: 'foreground', launch: false },
  undefer: { group: 'state', effect: 'undefer', pending: 'foreground', launch: false },
  reopen: { group: 'manage', effect: 'reopen', pending: 'foreground', launch: false },
  close: { group: 'manage', effect: 'close-issue', pending: 'foreground', launch: false },
  snooze: { group: 'manage', effect: 'snooze', pending: 'foreground', launch: false },
  unsnooze: { group: 'manage', effect: 'unsnooze', pending: 'foreground', launch: false },
  'mark-reviewed': { group: 'state', effect: 'mark-reviewed', pending: 'foreground', launch: false, role: { min: 'maintainer', label: 'Mark reviewed' } },
  'close-pr': { group: 'state', effect: 'close-pr', pending: 'foreground', launch: false, role: { min: 'maintainer', label: 'Close PR' } },
  'rerun-checks': { group: 'state', effect: 'rerun-checks', pending: 'foreground', launch: false, role: { min: 'maintainer', label: 'Re-run checks' } },
  merge: { group: 'state', effect: 'merge', pending: 'foreground', launch: false, role: { min: 'maintainer', label: 'Merge' } },
  'merge-now': { group: 'state', effect: 'merge', pending: 'foreground', launch: false, role: { min: 'maintainer', label: 'Merge now' } },
  'accept-item': { group: 'state', effect: 'accept-item', pending: 'foreground', launch: false },
  'file-follow-up': { group: 'state', effect: 'file-follow-up', pending: 'foreground', launch: false },
  'answer-input': { group: 'state', effect: 'answer-owner-input', pending: 'foreground', launch: false },
  flag: { group: 'state', effect: 'flag-card', pending: 'foreground', launch: false },
  bind: { group: 'state', effect: 'bind-thread', pending: 'foreground', launch: false },
  cancel: { group: 'state', effect: 'cancel-queued', pending: 'foreground', launch: false },
  'move-to-top': { group: 'state', effect: 'reorder-queue', pending: 'foreground', launch: false },
  // docketship#4304: the needs card of an autostart repo that is switched off turns the repo back on.
  'turn-on': { group: 'state', effect: 'turn-on-repo', pending: 'foreground', launch: false },
  // docketship#4075: the four actions of a `lesson:` row. Its Retire is its own op, since `retire` settles a row's thread.
  promote: { group: 'state', effect: 'promote-lesson', pending: 'foreground', launch: false },
  'retire-lesson': { group: 'state', effect: 'retire-lesson', pending: 'foreground', launch: false },
  'open-lesson': { group: 'goto', effect: 'navigate', pending: 'link', launch: false },
  'open-evidence': { group: 'goto', effect: 'navigate', pending: 'link', launch: false },
} as const satisfies Record<ActionOp, ActionSpec>

/** An op's spec as the wide `ActionSpec`, for a field (`role`) that only some entries carry; `ACTION_SPEC[op]` is the narrow literal type that `LaunchOp` reads. */
export function actionSpec(op: ActionOp): ActionSpec {
  return ACTION_SPEC[op]
}

/** An op that starts a thread. */
export type LaunchOp = { [K in ActionOp]: (typeof ACTION_SPEC)[K]['launch'] extends true ? K : never }[ActionOp]

export function isLaunchOp(op: ActionOp): op is LaunchOp {
  return ACTION_SPEC[op].launch
}

/** The ops that start a thread, in the order `ACTION_SPEC` lists them. */
export const LAUNCH_OPS: readonly LaunchOp[] = (Object.keys(ACTION_SPEC) as ActionOp[]).filter(isLaunchOp)
