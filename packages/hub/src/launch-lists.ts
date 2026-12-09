// docketship#4926: the hub's runners each copied the local and foreign launch lists into one list on every pass, and searched it once per thread they asked about.
// A ledger merge builds new lists (`mergeLedger`), so what a runner reads of them is kept per list while the hub hands over the same lists at the same lengths;
// a pass over an unchanged ledger then copies and walks no launch. `settle-ledger.ts` keys its reads of the automation list the same way.
import type { LaunchRecord, LedgerSnapshot } from '../../../src/core/model.ts'

type Launches = Pick<LedgerSnapshot, 'launches' | 'foreign'>

interface Held {
  length: number
  foreign: readonly LaunchRecord[] | undefined
  foreignLength: number
  all: LaunchRecord[]
  launched?: ReadonlySet<string>
}

const held = new WeakMap<readonly LaunchRecord[], Held>()

function heldFor(ledger: Launches): Held {
  const found = held.get(ledger.launches)
  const foreignLength = ledger.foreign?.length ?? 0
  if (found !== undefined && found.length === ledger.launches.length && found.foreign === ledger.foreign && found.foreignLength === foreignLength) return found
  const next: Held = { length: ledger.launches.length, foreign: ledger.foreign, foreignLength, all: [...ledger.launches, ...(ledger.foreign ?? [])] }
  held.set(ledger.launches, next)
  return next
}

/** The local launches, then the foreign ones, as one list. The list is shared: a caller reads it and never changes it. */
export function allLaunches(ledger: Launches): readonly LaunchRecord[] {
  return heldFor(ledger).all
}

/** The threads docketship launched: a launch record of any kind but `adopted`, local or foreign. */
export function launchedThreadIds(ledger: Launches): ReadonlySet<string> {
  const entry = heldFor(ledger)
  entry.launched ??= new Set(entry.all.filter((l) => l.kind !== 'adopted').map((l) => l.threadId))
  return entry.launched
}
