import type { Action, Row } from '../../../../src/core/model.js'
import type { RoleGate } from '../../../../src/policy/viewer.js'

/** The gate's one read, which is all the row overlay needs of a `RoleGate`; the hub passes its own. */
export type RoleRefusals = Pick<RoleGate, 'cachedRefusal'>

/**
 * `rows` with each Merge, Merge now, Mark reviewed and Fix button the viewer's role does not reach read as disabled, the reason being the tooltip
 * (TEAM-4, #45). A button already disabled keeps its own reason. A row with no gated button is returned as it came.
 */
export function gateRows<R extends Row>(rows: readonly R[], gate: RoleRefusals): R[] {
  const gated = (action: Action): Action => {
    if (action.disabled !== undefined) return action
    const reason = gate.cachedRefusal(action.op)
    return reason === null ? action : { ...action, disabled: reason }
  }
  return rows.map((row) => {
    const actions = row.presentation.actions
    return actions.some((a) => a.disabled === undefined && gate.cachedRefusal(a.op) !== null)
      ? { ...row, presentation: { ...row.presentation, actions: actions.map(gated) } }
      : row
  })
}

