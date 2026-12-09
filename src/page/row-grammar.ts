// Row button grammar (reqts/row-actions-ux.md): which op takes which slot of the action cell. What each op's click means and which
// pending pattern it follows sit in `ACTION_SPEC` (src/core/action-spec.ts). Pure functions: no React, no icons, so the page state can import it.
import type { Action, ActionOp } from '../core/model.js'

/** The cell's companion slot takes the first present op of this list (spec §1). */
const COMPANION_ORDER: readonly ActionOp[] = ['snooze', 'unsnooze', 'open', 'open-pr', 'open-blocker', 'stop', 'start-now']

export interface ActionLayout {
  primary: Action | null
  companion: Action | null
  /** A queued row's Move to top (docketship#1497): a third button between the primary (Cancel) and the companion (Start now). */
  extra: Action | null
  /** Every action the row has, the primary and companion included, in the order the server listed them (spec §1). */
  menu: Action[]
}

/** Picks a presentation's primary slot and companion slot; the ⋯ menu lists every action. */
export function layoutActions(actions: readonly Action[], primary: ActionOp | undefined): ActionLayout {
  const primaryAction = primary === undefined ? null : (actions.find((a) => a.op === primary) ?? null)
  const rest = actions.filter((a) => a !== primaryAction)
  const companion = COMPANION_ORDER.map((op) => rest.find((a) => a.op === op)).find((a) => a !== undefined) ?? null
  const extra = companion?.op === 'start-now' ? (rest.find((a) => a.op === 'move-to-top') ?? null) : null
  return { primary: primaryAction, companion, extra, menu: [...actions] }
}

