// docketship#2499: the message class's candidate filter, in one place. The live runner (`automation-message.ts`) applies it before it writes a record, and the shadow (`automation-shadow.ts`) applies it before it logs a decision,
// so the shadow logs no message decision that the runner's `stillDue` re-check would skip on the same inputs. Pure: no I/O, no clock.
import { cancelledSettles, firstBy } from '../../../src/core/cancelled-settles.ts'
import type { AutomationAction, LedgerSnapshot, Row, T3Snapshot, ThreadFacts } from '../../../src/core/model.ts'
import { launchedThreadIds } from './launch-lists.ts'
import { buildLedgerFacts, type LedgerFacts } from '../../../src/core/ledger-facts.ts'
import { newestMessage } from '../../../src/core/work.ts'

/** The rules the hub's message runner sends: `due()`'s goal, nudge, wake and stop-wakes, the hand rules, and the settle the wake send's failure path creates. */
const MESSAGE_RULES: ReadonlySet<string> = new Set(['goal', 'nudge', 'wake', 'stop-wakes', 'settle-hand', 'settle-undelivered'])
export const isMessageRule = (rule: string): boolean => MESSAGE_RULES.has(rule)

/** A nudge on a hand subject and a settle-hand are the hand rules. */
export const isHandAction = (action: AutomationAction): boolean => action.rule === 'settle-hand' || (action.rule === 'nudge' && action.subject.startsWith('hand:'))
/** The rules that need a thread docketship launched: a hand thread (no launch record) gets only the hand rules. */
export const needsLaunch = (action: AutomationAction): boolean => action.rule === 'goal' || action.rule === 'wake' || (action.rule === 'nudge' && !isHandAction(action))

/** As the bridge's `foreignThread`: a launch another bridge made and this ledger holds no launch of. */
export function foreignThreadsOf(ledger: Pick<LedgerSnapshot, 'launches' | 'foreign'>): (threadId: string) => boolean {
  const foreignIds = new Set((ledger.foreign ?? []).map((l) => l.threadId))
  const ownIds = new Set(ledger.launches.map((l) => l.threadId))
  return (threadId) => foreignIds.has(threadId) && !ownIds.has(threadId)
}

/** The inputs the filter reads: the rows and T3 facts of one derive, and the ledger (with any records the runner wrote over it). */
export interface LiveView {
  rows: readonly Row[]
  t3: T3Snapshot
  threads: readonly ThreadFacts[]
  ledger: LedgerSnapshot
  /** docketship#4743: the facts of `ledger` when the runner holds them for an unchanged ledger; absent, the ledger is read here. */
  facts?: LedgerFacts
}

/**
 * The message actions among `actions` that the runner would still send: a thread T3 cancelled is the settle class's (its `cancelledSettles` action, or a pending `settle-cancelled` record while no user message follows),
 * a foreign thread's actions go to the other bridge except `stop-wakes`, and a goal, wake or row nudge needs a thread docketship launched. An action of another class passes through. The result holds the same objects, in order.
 */
export function liveMessageActions<A extends AutomationAction>(actions: readonly A[], view: LiveView): A[] {
  const foreign = foreignThreadsOf(view.ledger)
  const facts = view.facts ?? buildLedgerFacts(view.ledger.automation)
  // docketship#4628: the thread list and the launches are read once into a map and a set, not searched once per record and once per action.
  // docketship#4926: kept per launch list, so a derive over an unchanged ledger copies no launch.
  const launched = launchedThreadIds(view.ledger)
  const threads = firstBy(view.threads)
  const cancelling = new Set([
    ...cancelledSettles({ rows: view.rows, ledger: view.ledger, t3: view.t3, foreign, facts }).map((a) => a.threadId),
    ...facts.pendingSettleCancelled.filter((r) => {
      const thread = threads.get(r.threadId)
      return thread === undefined || newestMessage(thread)?.role !== 'user'
    }).map((r) => r.threadId),
  ])
  return actions.filter((a) => {
    if (!isMessageRule(a.rule) || !('threadId' in a)) return true
    if (cancelling.has(a.threadId)) return false
    if (a.rule !== 'stop-wakes' && foreign(a.threadId)) return false
    return !needsLaunch(a) || launched.has(a.threadId)
  })
}
