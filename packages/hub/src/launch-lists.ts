// docketship#4926: the hub's runners each copied the local and foreign launch lists into one list on every pass, and searched it once per thread they asked about.
// A ledger merge builds new lists (`mergeLedger`), so what a runner reads of them is kept per list while the hub hands over the same lists at the same lengths;
// a pass over an unchanged ledger then copies and walks no launch. `settle-ledger.ts` keys its reads of the automation list the same way.
import type { LaunchRecord, LedgerSnapshot, ThreadLaunch } from '../../../src/core/model.ts'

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

/**
 * docketship#316: every launch, then the per-thread record of each thread no launch names (a later launch of the same subject replaced it). For the rules that ask who started a thread; a count of
 * launches reads `allLaunches`.
 */
export function startedLaunches(ledger: Launches & Pick<LedgerSnapshot, 'threadLaunches'>): readonly ThreadLaunch[] {
  const all = allLaunches(ledger)
  if (ledger.threadLaunches === undefined) return all
  const named = new Set(all.map((l) => l.threadId))
  return [...all, ...ledger.threadLaunches.filter((l) => !named.has(l.threadId))]
}

/** docketship#106: a launch of a lesson's promote thread, whether or not it failed. */
export const isPromoteLaunch = (l: Pick<LaunchRecord, 'kind'>): boolean => l.kind === 'promote'

/** The promote launches of a ledger: those of `launches` (local and hub-recorded) and those of `foreign`. */
export interface PromoteLaunches {
  local: readonly LaunchRecord[]
  foreign: readonly LaunchRecord[]
}

interface HeldPromotes {
  length: number
  foreign: readonly LaunchRecord[] | undefined
  foreignLength: number
  promotes: PromoteLaunches
}

const heldPromotes = new WeakMap<readonly LaunchRecord[], HeldPromotes>()

const lengthOf = (list: readonly LaunchRecord[] | undefined): number => list?.length ?? 0

const holdPromotes = (ledger: Launches, promotes: PromoteLaunches): void => {
  heldPromotes.set(ledger.launches, { length: ledger.launches.length, foreign: ledger.foreign, foreignLength: lengthOf(ledger.foreign), promotes })
}

/** `mergeLedger` hands over the promote launches it already found (one list per report, kept with the report's parse), so a ledger merged again scans no launch for its kind. */
export function registerPromoteLaunches(ledger: Launches, promotes: PromoteLaunches): void {
  holdPromotes(ledger, promotes)
}

/**
 * The promote launches of a ledger. A ledger from `mergeLedger` carries them; any other ledger is scanned once per list while the list keeps its length.
 * The lists are shared: a caller reads them and never changes them.
 */
export function promoteLaunches(ledger: Launches): PromoteLaunches {
  const found = heldPromotes.get(ledger.launches)
  if (found !== undefined && found.length === ledger.launches.length && found.foreign === ledger.foreign && found.foreignLength === lengthOf(ledger.foreign)) return found.promotes
  const promotes: PromoteLaunches = { local: ledger.launches.filter(isPromoteLaunch), foreign: ledger.foreign?.filter(isPromoteLaunch) ?? [] }
  holdPromotes(ledger, promotes)
  return promotes
}
