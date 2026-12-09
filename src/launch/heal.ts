// docketship#1930: the one path an automatic repair takes. It checks the 24 h cap over every bridge's records, writes the `heal:<invariant>` record, then repairs.
// The record goes in first, as `fix` does, so a repair that throws still counts as spent and the next tick does not repeat it.
import { healBlocked, healRecord, type HealInput } from '../core/heal.js'
import type { AutomationRecord } from '../core/model.js'

export interface HealDeps {
  /** The ledger the record goes in. A shared ledger copies it to the store, so the other bridge's cap sees it. The hub's writes to the shared store are async (docketship#2610), so `recordAutomation` may return a promise. */
  ledger: { automation(): readonly AutomationRecord[]; recordAutomation(record: AutomationRecord, commandId: string): void | Promise<void> }
  now: () => Date
  newId: () => string
  /** A repair the cap blocked: the row goes to the owner. The caller decides how its subject says so. */
  escalate: (input: HealInput) => void | Promise<void>
}

export type HealOutcome = 'repaired' | 'failed' | 'capped'

/** Runs `repair` unless `input.subject` already had a repair of `input.invariant` in the last 24 h (with `input.perCause`, one of `input.cause`); then it calls `escalate` and runs nothing. */
export async function runHeal(deps: HealDeps, input: HealInput, repair: () => Promise<void>): Promise<HealOutcome> {
  const now = deps.now()
  if (healBlocked(deps.ledger.automation(), input.subject, input.invariant, now, input.perCause === true ? input.cause : undefined)) {
    await deps.escalate(input)
    return 'capped'
  }
  await deps.ledger.recordAutomation(healRecord({ ...input, at: now.toISOString() }), deps.newId())
  try {
    await repair()
    return 'repaired'
  } catch {
    return 'failed'
  }
}
