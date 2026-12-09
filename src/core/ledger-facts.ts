// docketship#4743: what the hub's message and GitHub passes ask of the automation ledger, read in one walk and kept while the ledger holds still.
// Pure: no I/O, no clock. `LedgerFactsMemo` keeps the walk's result per runner; `overlayFacts` lays a runner's own records over it without another walk of the base.
import type { AutomationRecord } from './model.js'

/** The newest `stop-request` of a run is found by this key. */
const stopKey = (threadId: string, runId: string): string => `${threadId}\u0000${runId}`

const NO_RECORDS: readonly AutomationRecord[] = []

export interface LedgerFacts {
  /** A plain array of the records, in ledger order (typed mutable because `LedgerSnapshot.automation` is; nothing writes it). Reading it never reads the list the facts were built from. */
  readonly records: AutomationRecord[]
  /** One thread's records in ledger order (`automationIndex` of `due()`). */
  get(threadId: string): readonly AutomationRecord[] | undefined
  /** Whether a record carries this command id. */
  hasCommandId(commandId: string): boolean
  /** Whether any record has no command id. */
  readonly unnamed: boolean
  /** A `settle-cancelled` record exists for the thread, whatever its status. */
  settledCancelled(threadId: string): boolean
  /** The newest `stop-request` record for the thread and run that is not dropped, as a search from the end finds it. */
  stopFor(threadId: string, runId: string): AutomationRecord | undefined
  /** The `settle-cancelled` records still pending, in ledger order. */
  readonly pendingSettleCancelled: readonly AutomationRecord[]
}

class Built implements LedgerFacts {
  readonly records: AutomationRecord[] = []
  unnamed = false
  readonly pendingSettleCancelled: AutomationRecord[] = []
  private readonly byThread = new Map<string, AutomationRecord[]>()
  private readonly commandIds = new Set<string>()
  private readonly settled = new Set<string>()
  private readonly stops = new Map<string, AutomationRecord>()

  /** One walk of `source`: each element is read once. */
  constructor(source: readonly AutomationRecord[]) {
    for (const r of source) {
      this.records.push(r)
      const list = this.byThread.get(r.threadId)
      if (list === undefined) this.byThread.set(r.threadId, [r])
      else list.push(r)
      if (r.commandId === undefined) this.unnamed = true
      else this.commandIds.add(r.commandId)
      if (r.rule === 'settle-cancelled') {
        this.settled.add(r.threadId)
        if (r.status === 'pending') this.pendingSettleCancelled.push(r)
      } else if (r.rule === 'stop-request' && r.status !== 'dropped' && r.key !== null) this.stops.set(stopKey(r.threadId, r.key), r)
    }
  }

  get(threadId: string): readonly AutomationRecord[] | undefined {
    return this.byThread.get(threadId)
  }
  hasCommandId(commandId: string): boolean {
    return this.commandIds.has(commandId)
  }
  settledCancelled(threadId: string): boolean {
    return this.settled.has(threadId)
  }
  stopFor(threadId: string, runId: string): AutomationRecord | undefined {
    return this.stops.get(stopKey(threadId, runId))
  }
}

/** The facts of `source`, read in one walk. */
export const buildLedgerFacts = (source: readonly AutomationRecord[]): LedgerFacts => new Built(source)

/**
 * `base` with `own` laid after its records, as `[...base.records, ...own]` reads. `base.records` is a plain array, so this reads nothing of the list `base` was built from; the cost is
 * a copy of the pointers plus one walk of `own`. The caller has checked that no record of `base` is hidden by `own` (`hasCommandId`).
 */
export function overlayFacts(base: LedgerFacts, own: readonly AutomationRecord[]): LedgerFacts {
  if (own.length === 0) return base
  const top = new Built(own)
  return {
    records: base.records.concat(own),
    get: (threadId) => {
      const below = base.get(threadId)
      const above = top.get(threadId)
      return above === undefined ? below : below === undefined ? above : below.concat(above)
    },
    hasCommandId: (commandId) => base.hasCommandId(commandId) || top.hasCommandId(commandId),
    unnamed: base.unnamed || top.unnamed,
    settledCancelled: (threadId) => base.settledCancelled(threadId) || top.settledCancelled(threadId),
    // The newest record wins, so a record laid on top of the base wins over the base's.
    stopFor: (threadId, runId) => top.stopFor(threadId, runId) ?? base.stopFor(threadId, runId),
    pendingSettleCancelled: base.pendingSettleCancelled.concat(top.pendingSettleCancelled),
  }
}

/** One thread's records from `facts`, empty when it has none. */
export const recordsOf = (facts: LedgerFacts, threadId: string): readonly AutomationRecord[] => facts.get(threadId) ?? NO_RECORDS

/**
 * The facts of the newest list a runner read, kept while the list holds still. The key is the list's identity and its length: the hub hands the same array until the ledger changes, and a list a test
 * grows in place changes length. A different list replaces the entry (one ledger per runner, so one entry).
 */
export class LedgerFactsMemo {
  private held: { source: readonly AutomationRecord[]; length: number; facts: LedgerFacts } | null = null

  of(source: readonly AutomationRecord[]): LedgerFacts {
    if (this.held !== null && this.held.source === source && this.held.length === source.length) return this.held.facts
    const facts = buildLedgerFacts(source)
    this.held = { source, length: source.length, facts }
    return facts
  }
}
