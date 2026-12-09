// docketship#4672: a launch verb that answers 409 before it asks the agent for anything marks the refusal, so a rule that wrote its spent record ahead of the verb can take the record back.
import { Conflict } from '@feathersjs/errors'

/** A 409 for a launch the hub refused before the agent was asked: no thread was started and no launch was counted. */
export const nothingLaunched = (message: string): Conflict => new Conflict(message, { launched: false })

/** True for an error `nothingLaunched` made, as the verb threw it or as its JSON body reads back (`data.launched`). */
export function isNothingLaunched(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const { code, data } = error as { code?: unknown; data?: unknown }
  return code === 409 && typeof data === 'object' && data !== null && (data as { launched?: unknown }).launched === false
}
