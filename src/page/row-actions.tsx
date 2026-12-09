import { type ActionGroup, type ActionOp } from '../core/model.js'
import type { PageRow } from '../core/page-rows-types.js'
import { ACTION_UI } from './action-ui.js'

// Story #315 (reqts/picker-page-rows.md): a row renders every `Action` in `row.presentation.actions`, in the server's order. This
// module owns the words, icons and placement; whether a row offers an action is the core's call (`present()` in src/core/present.ts).




/** #765: the ops that act on the row's thread, so the ones whose button names the machine that holds it. */
const THREAD_OPS: ReadonlySet<ActionOp> = new Set<ActionOp>(['open', 'reply', 'resolve-conflict', 'comment-line', 'stop', 'settle'])

/** docketship#4791: the settle of a `verify-failed` row settles a thread whose verify command did not pass, so the button says so. */
const settlesAnyway = (row: PageRow, op: ActionOp): boolean => op === 'settle' && row.state.facts.kind === 'needs-owner' && row.state.facts.need === 'verify-failed'

/** An op's button text: a thread op on a row that names a machine reads `Open thread (Beta)`. */
export function labelFor(row: PageRow, op: ActionOp): string {
  if (op === 'resume' && row.state.kind === 'busy' && row.state.work.kind === 'ended' && row.state.work.ending.kind === 'waiting-on' && row.state.work.ending.wait.kind === 'james') return 'Done'
  const label = settlesAnyway(row, op) ? 'Settle anyway' : ACTION_UI[op].label
  return row.threadMachine !== null && THREAD_OPS.has(op) ? `${label} (${row.threadMachine})` : label
}










/** ENV-4 (#744): the ops that take an `environmentId`, so the ones the dropdown sits beside. */
export const ENVIRONMENT_OPS: ReadonlySet<ActionOp> = new Set<ActionOp>(['start', 'start-new', 'answer', 'review'])











/** The ⋯ menu's group headings (spec §1.1). */
export const GROUP_HEADINGS: Record<ActionGroup, string> = { state: 'This state', thread: 'Thread', goto: 'Go to', manage: 'Manage' }




