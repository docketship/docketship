import { threadMessage } from '../../src/templates/context-bundle.js'
import { answerMessage, approveMessage, defineMessage, firstMessage, reviewMessage, unblockMessage } from '../../src/templates/briefs.js'
import { ROWS, THREAD_CASES } from '../fixtures/brief/rows.js'

export const BUILDERS = { start: firstMessage, answer: answerMessage, review: reviewMessage, unblock: unblockMessage, define: defineMessage, approve: approveMessage }

/** docketship#1431: the goldens hold `[[contract]]` and `[[work-rules]]` stubs, so a test that reads the partial text in a brief renders the brief with the real partials. Keys are the golden file names. */
export function renderedBriefs(): Record<string, string> {
  const briefs: Record<string, string> = {}
  for (const [name, row] of Object.entries(ROWS)) briefs[`${name}.txt`] = BUILDERS[name.split('-')[0] as keyof typeof BUILDERS](row)
  for (const [name, [row, history]] of Object.entries(THREAD_CASES)) briefs[`${name}.txt`] = threadMessage(row, history)
  return briefs
}
