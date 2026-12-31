import type { Action, ActionOp } from '../core/model.js'
import type { PageRow } from '../core/page-rows-types.js'
import { isWebUrl, issueUrlOf, prLinkOf } from './row-format.js'

/** The ops that need typed input. A click opens the row's expand panel, where the text box (or the review items) sits. */
export const INPUT_OPS: ReadonlySet<ActionOp> = new Set<ActionOp>(['reply', 'answer-with-text', 'bind', 'accept-item', 'file-follow-up'])

/**
 * Where an op that opens a page goes, or null when the click posts the op instead: the thread's web url for Open, the PR for Open PR, the first blocking issue for Open blocker, the issue for Open issue, and the parent epic for Open epic.
 */
export function linkFor(row: PageRow, op: ActionOp): string | null {
  // docketship#4075: a `lesson:` row's link ops carry their own address.
  const own = row.presentation.actions.find((action) => action.op === op)?.href
  if (own !== undefined) return own
  switch (op) {
    case 'open':
      return row.threadUrl !== null && isWebUrl(row.threadUrl) ? row.threadUrl : null
    case 'open-pr':
      return prLinkOf(row)?.url ?? null
    case 'open-blocker': {
      const { facts } = row.state
      const ref = facts.kind === 'blocked' ? facts.refs[0] : undefined
      return ref === undefined ? null : issueUrlOf(ref)
    }
    case 'open-issue': {
      // A PR row opens the first issue it closes; a story or epic opens its own issue.
      if (row.kind === 'pr') {
        const ref = row.closes[0]
        return ref === undefined ? null : issueUrlOf(ref)
      }
      return row.url === '' ? null : row.url
    }
    case 'open-epic':
      return row.epic === null ? null : row.epic.url
    case 'open-branch':
      return row.url === '' ? null : row.url
    default:
      return null
  }
}

/** What `actionOutcome` reads besides the action. */
export interface ActionContext {
  row: PageRow
  /** A request is open for the row. */
  inFlight: boolean
  /** True while this action asks first (Confirm or Yes and Cancel are showing for it). */
  confirming: boolean
}

/**
 * What a row action shows and what a click on it does, as a tag. `CellAction` (the cell buttons), `MenuAction` (the ⋯ menu) and
 * `SideAction` (the expand panel's side column) each render the tag in their own markup:
 * - `disabled`: shows the reason; a click does nothing.
 * - `busy`: shows working; a click does nothing.
 * - `link`: opens `href` in a new tab.
 * - `confirm`: the action is asking; Yes posts the op, Cancel clears the question. `prompt` is the question, when the action has one.
 * - `input`: opens the row's expand panel, where the text box sits.
 * - `snooze`: opens the row's Snooze popover.
 * - `ask`: starts the question (an action with `confirm`).
 * - `post`: posts the op.
 */
export type ActionOutcome =
  | { kind: 'disabled'; reason: string }
  | { kind: 'busy' }
  | { kind: 'link'; href: string }
  | { kind: 'confirm'; prompt: string | undefined }
  | { kind: 'input' }
  | { kind: 'snooze' }
  | { kind: 'ask'; prompt: string }
  | { kind: 'post' }

/** The first rule that matches wins: disabled, busy, link, confirm, input, snooze, ask, post. */
export function actionOutcome(action: Action, { row, inFlight, confirming }: ActionContext): ActionOutcome {
  const { op } = action
  if (action.disabled !== undefined) return { kind: 'disabled', reason: action.disabled }
  if (inFlight) return { kind: 'busy' }
  const href = linkFor(row, op)
  if (href !== null) return { kind: 'link', href }
  if (confirming) return { kind: 'confirm', prompt: action.confirm }
  if (INPUT_OPS.has(op)) return { kind: 'input' }
  if (op === 'snooze') return { kind: 'snooze' }
  if (action.confirm !== undefined) return { kind: 'ask', prompt: action.confirm }
  return { kind: 'post' }
}
