// #2072: the hub's transition sync from the bridges. The hub owns state in the end; until the cutover it reads what the bridges hold.
// - Repos: the allowlist is the hub's own registry plus every connected machine's (`unionRepos`).
// - Ledger: the bridges' shared ledger (`launch`, `snooze` and `automation` record sets, and `thread-records`) is read from the shared store through a
//   read-only view that throws on any write, and each agent reports its machine's picker.db launches. `mergeLedger` layers the store's records over the
//   agents' reports, which stand in for picker.db.
import { createHash } from 'node:crypto'
import type { ThreadRecord, AutomationRecord, LaunchRecord, LedgerSnapshot, SnoozeRecord, ThreadLaunch } from '../../../src/core/model.ts'
import { AutomationRecordSchema, LaunchRecordSchema, SnoozeRecordSchema } from '../../../src/core/model.ts'
import { reuseIfUnchanged } from '../../../src/core/reuse-parsed.ts'
import { isPromoteLaunch, registerPromoteLaunches } from './launch-lists.ts'
import { adoptedOf, ADOPTED_SET, foreignLaunchOf, hubLaunchOf, SharedAutomationSchema, SharedLaunchSchema, readThreadLaunches, THREAD_LAUNCH_SET, AUTOSTART_LAUNCH_SET, AutostartLaunchSchema, type AutostartLaunch, type SharedLaunch } from '../../../src/launch/shared-ledger.ts'
import { queueKeysOf, START_QUEUE_SET } from '../../../src/launch/shared-start-queue.ts'
import { AUTOSTART_REPOS_KEY, DISABLED_REPOS_KEY, parseAutostartRepos, parseDisabledRepos } from '../../../src/state/prefs-store.ts'
import { STORY_BUDGET_KEY } from '../../../src/budget/story-budget-limits.ts'
import { isThreadLimitsKey } from '../../../src/limits/store.ts'
import { STORY_ORDER_PREFIX } from '../../../src/util/pref-keys.ts'
import { THREAD_RECORDS_SET } from '../../../src/state/thread-record.ts'
import { LOG_FROM_START, type StateStore } from '../../../src/state/state-store.ts'
import { z } from 'zod'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import type { ReportedLedger, ReportedMachine } from './agent-link.ts'
import type { AutomationWriter } from './row-thread-verbs.ts'
import { putAutomationRecords, readPendingAutomation } from '../../../src/state/pending-index.ts'
import { createLoopStarter, realLoopTimers, type LoopTimers } from './jittered-loop.ts'
import { sameStoredData } from './same-stored-data.ts'

/** The allowlist: `own` first, then each machine's list in the order the machines first reported. A repo keeps the first spelling seen (the hub's own, else the first reported); the comparison is case-insensitive. */
export function unionRepos(own: readonly string[], reported: ReadonlyArray<readonly string[]>): string[] {
  const seen = new Map<string, string>()
  for (const repo of [...own, ...reported.flat()]) if (!seen.has(repo.toLowerCase())) seen.set(repo.toLowerCase(), repo)
  return [...seen.values()]
}

const refuse = (method: string) => (): never => {
  throw new Error(`the bridge's store is read-only to the hub: ${method} refused`)
}

/**
 * `store` with every method that writes, deletes, claims or appends replaced by one that throws. The reads pass through unprefixed, so the hub sees the bridge's keys.
 * `close` does nothing: the hub's own handle closes the store.
 */
export function readOnlyView(store: StateStore): StateStore {
  return {
    get: (key) => store.get(key),
    getRecords: (set, ids) => store.getRecords(set, ids),
    getAllRecords: (set) => store.getAllRecords(set),
    readAfter: (log, cursor, opts) => store.readAfter(log, cursor, opts),
    lastCursor: (log) => store.lastCursor(log),
    firstCursor: (log) => store.firstCursor(log),
    inventory: () => store.inventory(),
    set: refuse('set'),
    delete: refuse('delete'),
    setIfAbsent: refuse('setIfAbsent'),
    putRecords: refuse('putRecords'),
    deleteRecords: refuse('deleteRecords'),
    append: refuse('append'),
    claimLease: refuse('claimLease'),
    renewLease: refuse('renewLease'),
    releaseLease: refuse('releaseLease'),
    claimFenced: refuse('claimFenced'),
    writeFenced: refuse('writeFenced'),
    releaseFenced: refuse('releaseFenced'),
    close: async () => undefined,
    traffic: () => store.traffic(),
  }
}

/**
 * `leases` names the lease keys `claimLease`, `releaseLease` and the fenced claims (`claimFenced`, `writeFenced`, `releaseFenced`) may take. A name ending in `*` matches by prefix.
 * `store` through `readOnlyView`, except that `putRecords` and `deleteRecords` work on the record sets in `sets` and `append` works on the logs in `logs`.
 * Every other write throws. One helper scopes each write the hub makes to the bridges' store, so a story that adds a set adds a name to its call.
 * `keys` names the plain keys `set` and `delete` may write (docketship#2288: the post-merge `verify:*` claim a check run leaves as `done`).
 */
export function writableSets(store: StateStore, sets: readonly string[], logs: readonly string[] = [], leases: readonly string[] = [], claims: readonly string[] = [], keys: readonly string[] = []): StateStore {
  const view = readOnlyView(store)
  /** A name ends in `*` to match every set or log that starts with the text before it (the row log's `rowlog:action:<subject>` streams); any other name matches itself. */
  const matches = (allowed: readonly string[], name: string): boolean => allowed.some((entry) => (entry.endsWith('*') ? name.startsWith(entry.slice(0, -1)) : entry === name))
  const guard = <A extends unknown[], R>(allowed: readonly string[], what: string, write: (name: string, ...rest: A) => Promise<R>) => (name: string, ...rest: A): Promise<R> => {
    if (!matches(allowed, name)) throw new Error(`the bridge's store is writable to the hub only for ${what} ${allowed.join(', ')}: ${name} refused`)
    return write(name, ...rest)
  }
  return {
    ...view,
    putRecords: guard(sets, 'record sets', (set, records: Record<string, unknown>) => store.putRecords(set, records)),
    deleteRecords: guard(sets, 'record sets', (set, ids: string[]) => store.deleteRecords(set, ids)),
    append: guard(logs, 'logs', (log, entry: unknown, maxLen?: number) => store.append(log, entry, maxLen)),
    // docketship#2292: a one-shot claim (`story-budget-park:<story>:<window>`) is a key set once.
    setIfAbsent: guard(claims, 'claim keys', (key, value: unknown, ttlMs?: number) => store.setIfAbsent(key, value, ttlMs)),
    // A lease is claimed and released under one name, as a bridge's drain does with `start-queue:claim:<key>`.
    claimLease: guard(leases, 'leases', (key, holder: string, ttlMs: number) => store.claimLease(key, holder, ttlMs)),
    releaseLease: guard(leases, 'leases', (key, holder: string) => store.releaseLease(key, holder)),
    renewLease: guard(leases, 'leases', (key, holder: string, ttlMs: number) => store.renewLease(key, holder, ttlMs)),
    set: guard(keys, 'keys', (key, value: unknown) => store.set(key, value)),
    delete: guard(keys, 'keys', (key) => store.delete(key)),
    // docketship#2231: a one-run effect claim (`effect:<subject>:launch:press:<id>`) is a fenced lease on a key in the same list.
    claimFenced: guard(leases, 'leases', (key, holder: string, ttlMs: number) => store.claimFenced(key, holder, ttlMs)),
    writeFenced: guard(leases, 'leases', (key, epoch: number, state: unknown, ttlMs: number) => store.writeFenced(key, epoch, state, ttlMs)),
    releaseFenced: guard(leases, 'leases', (key, epoch: number) => store.releaseFenced(key, epoch)),
  }
}

/** The store a hub automation writer writes through: the `automation` set, its pending index (src/state/pending-index.ts) and the change log. */
export const writableAutomationStore = (store: StateStore): StateStore => writableSets(store, ['automation', 'automation-pending'], ['ledger:changes'], [], [], ['automation-pending:built'])

/** The bridges' change log: each write to a shared set names its record here, so the other bridges reload it. */
const LEDGER_CHANGES_LOG = 'ledger:changes'
const LEDGER_CHANGES_MAX_LEN = 5000
/** #2584 P5: how long one blocking read of the change log waits before the watcher reads again (a wait that ends empty refreshes nothing). */
const WATCH_WAIT_MS = 20_000
/** The base pause after a failed read of the change log (jittered 0.5 to 1.5 times). */
const WATCH_RETRY_MS = 5_000

/**
 * #2228: writes the `stop-request` records of `rows/{id}:stop` into the shared `automation` set, keyed by command id as the bridge's shared ledger keys them,
 * then names each write in the change log. The rule is not in the bridge's `SHARED_RULES` (its bridge keeps it in picker.db, because a thread lives on one bridge),
 * but the hub holds no picker.db; the shared set is the one place every bridge and the hub's merged ledger read. The record is per thread and run, not per subject.
 */
export function createAutomationWriter(store: StateStore): AutomationWriter {
  const held = new Map<string, AutomationRecord>()
  /** The first `pending()` of this writer scans the set once, so records an older writer saved without an index entry are found. */
  let scanned = false
  const put = async (id: string, record: AutomationRecord): Promise<void> => {
    await putAutomationRecords(store, { [id]: { ...record, commandId: id } })
    await store.append(LEDGER_CHANGES_LOG, { set: 'automation', id }, LEDGER_CHANGES_MAX_LEN)
  }
  return {
    record: async (id, record) => {
      held.set(id, record)
      await put(id, record)
    },
    pending: () => {
      const rescan = !scanned
      scanned = true
      return readPendingAutomation(store, { rescan })
    },
    // `record` is the stored record when the caller read it back (a runner started after a hub restart holds nothing in `held`). A mark with neither throws: a silent no-op left a dropped record pending in the store, and every later pass re-derived for it.
    mark: async (id, status, record) => {
      const base = record ?? held.get(id)
      held.delete(id)
      if (base === undefined) throw new Error(`automation record ${id} cannot be marked ${status}: the writer holds no record for it`)
      await put(id, { ...base, status })
    },
  }
}

/** What one read of the bridges' shared ledger holds, parsed. A record that fails its schema is skipped and warned. */
export interface SharedRead {
  launches: SharedLaunch[]
  snoozes: SnoozeRecord[]
  /** Keyed by command id, as the bridge's shared ledger keys them. */
  automation: Array<[string, AutomationRecord]>
  threadRecords: Map<string, ThreadRecord[]>
  /** The subject keys waiting in the bridges' shared start queue, in launch order (#2082). */
  startQueue: string[]
  /** docketship#2229: the shared `adopted` set, thread id to subject key. */
  adopted: Record<string, string>
  /** #2100: the repos the bridges' shared `repos:disabled` pref turns off, lowercase. */
  disabledRepos: string[]
  /** docketship#2161: the bridges' shared `autostart:repos` allowlist, lowercase, or null when the pref is unset. */
  autostartRepos: string[] | null
  /** docketship#2259, #2347: the shared limit prefs (`settings:thread-limits`, each machine's `settings:thread-limits:<host>` and `settings:story-budget`), key to the stored JSON text. */
  threadLimitPrefs: Record<string, string>
  /** docketship#2288: the shared `autostart-launch` set, one record per accepted autostart launch. Absent: none read. */
  autostartRecords?: AutostartLaunch[]
  /** docketship#316: the shared `thread-launch` set, one launch record per thread. Absent: none read. */
  threadLaunches?: ThreadLaunch[]
}

const ThreadRecordSchema = z.object({ login: z.string().min(1), threadId: z.string().min(1), subject: z.string().min(1) })

const PREFS_SET = 'prefs'

const SHARED_SETS = ['launch', 'snooze', 'automation', THREAD_RECORDS_SET, START_QUEUE_SET, PREFS_SET, ADOPTED_SET, AUTOSTART_LAUNCH_SET, THREAD_LAUNCH_SET]

type SetName = 'launch' | 'snooze' | 'automation' | typeof THREAD_RECORDS_SET | typeof START_QUEUE_SET | typeof PREFS_SET | typeof ADOPTED_SET | typeof AUTOSTART_LAUNCH_SET
type Warn = (message: string) => void

const skip = (warn: Warn, what: string, id: string, error: z.ZodError): void => warn(`hub: shared ${what} record ${id} skipped: ${error.message.slice(0, 200)}`)

function parseLaunches(records: Record<string, unknown>, warn: Warn): SharedLaunch[] {
  const out: SharedLaunch[] = []
  for (const [id, value] of Object.entries(records)) {
    const parsed = SharedLaunchSchema.safeParse(value)
    if (parsed.success) out.push(parsed.data)
    else skip(warn, 'launch', id, parsed.error)
  }
  return out
}

function parseAutostartRecords(records: Record<string, unknown>, warn: Warn): AutostartLaunch[] {
  const out: AutostartLaunch[] = []
  for (const [id, value] of Object.entries(records)) {
    const parsed = AutostartLaunchSchema.safeParse(value)
    if (parsed.success) out.push(parsed.data)
    else skip(warn, 'autostart launch', id, parsed.error)
  }
  return out
}

function parseSnoozes(records: Record<string, unknown>, warn: Warn): SnoozeRecord[] {
  const out: SnoozeRecord[] = []
  for (const [id, value] of Object.entries(records)) {
    const parsed = SnoozeRecordSchema.safeParse(value)
    if (parsed.success) out.push(parsed.data)
    else skip(warn, 'snooze', id, parsed.error)
  }
  return out.sort((a, b) => (a.subjectKey < b.subjectKey ? -1 : a.subjectKey > b.subjectKey ? 1 : 0))
}

function parseAutomation(records: Record<string, unknown>, warn: Warn): Array<[string, AutomationRecord]> {
  const out: Array<[string, AutomationRecord]> = []
  for (const [id, value] of Object.entries(records)) {
    const parsed = SharedAutomationSchema.safeParse(value)
    if (parsed.success) out.push([id, parsed.data])
    else skip(warn, 'automation', id, parsed.error)
  }
  return out
}

function parseThreadRecords(records: Record<string, unknown>): Map<string, ThreadRecord[]> {
  const out = new Map<string, ThreadRecord[]>()
  for (const value of Object.values(records)) {
    const parsed = ThreadRecordSchema.safeParse(value)
    if (parsed.success) out.set(parsed.data.subject, [...(out.get(parsed.data.subject) ?? []), { login: parsed.data.login, threadId: parsed.data.threadId }])
  }
  return out
}

/** #2089: each shared set parsed on its own, so the hub re-reads and re-parses only a set whose counter moved. */
interface SetParts {
  launches: SharedLaunch[]
  snoozes: SnoozeRecord[]
  automation: Array<[string, AutomationRecord]>
  threadRecords: Map<string, ThreadRecord[]>
  startQueue: string[]
  adopted: Record<string, string>
  disabledRepos: string[]
  autostartRepos: string[] | null
  threadLimitPrefs: Record<string, string>
  autostartRecords: AutostartLaunch[]
  threadLaunches: ThreadLaunch[]
}

/** The string a `prefs` record holds (`{ value }`, as the bridge's shared prefs write it); undefined for a missing or malformed record. */
const prefValueOf = (records: Record<string, unknown>, key: string): string | undefined => {
  const parsed = z.object({ value: z.string() }).safeParse(records[key])
  return parsed.success ? parsed.data.value : undefined
}

/**
 * #5277: one stored set held row by row, patched from the `ledger` change pages. A refresh parses only the rows that moved, and the set's part is rebuilt from the held parses in id order, the
 * order `listLedger` returns. `dirty` is true while a moved row holds data the last built part does not.
 */
interface HeldStoredSet<T> {
  data: Map<string, unknown>
  parsed: Map<string, T>
  /** The held ids ascending; undefined after an id was added or removed, until the next build sorts them again. */
  order: string[] | undefined
  dirty: boolean
}

const heldStoredSet = <T>(): HeldStoredSet<T> => ({ data: new Map(), parsed: new Map(), order: undefined, dirty: false })

/** Applies one moved row: a tombstone drops it, a row with new data replaces its parse, and a row rewritten with the same data changes nothing. */
function moveHeldRow<T>(held: HeldStoredSet<T>, id: string, change: { deleted: boolean; data: unknown }, parse: (id: string, value: unknown) => T | undefined): void {
  const had = held.data.has(id)
  if (change.deleted) {
    if (!had) return
    held.data.delete(id)
    held.parsed.delete(id)
    held.order = undefined
    held.dirty = true
    return
  }
  if (had && sameStoredData(held.data.get(id), change.data)) return
  if (!had) held.order = undefined
  held.data.set(id, change.data)
  const parsed = parse(id, change.data)
  if (parsed === undefined) held.parsed.delete(id)
  else held.parsed.set(id, parsed)
  held.dirty = true
}

function builtHeldPart<T>(held: HeldStoredSet<T>): T[] {
  held.order ??= [...held.data.keys()].sort()
  held.dirty = false
  const out: T[] = []
  for (const id of held.order) {
    const parsed = held.parsed.get(id)
    if (parsed !== undefined) out.push(parsed)
  }
  return out
}

async function readSet<K extends keyof SetParts>(store: StateStore, warn: Warn, key: K): Promise<SetParts[K]> {
  const read = async (set: SetName) => store.getAllRecords(set)
  switch (key) {
    case 'launches': return parseLaunches(await read('launch'), warn) as SetParts[K]
    case 'snoozes': return parseSnoozes(await read('snooze'), warn) as SetParts[K]
    case 'automation': return parseAutomation(await read('automation'), warn) as SetParts[K]
    case 'threadRecords': return parseThreadRecords(await read(THREAD_RECORDS_SET)) as SetParts[K]
    case 'disabledRepos': return parseDisabledRepos(prefValueOf(await store.getRecords(PREFS_SET, [DISABLED_REPOS_KEY]), DISABLED_REPOS_KEY)).map((repo) => repo.toLowerCase()) as SetParts[K]
    case 'autostartRepos': return (parseAutostartRepos(prefValueOf(await store.getRecords(PREFS_SET, [AUTOSTART_REPOS_KEY]), AUTOSTART_REPOS_KEY))?.map((repo) => repo.toLowerCase()) ?? null) as SetParts[K]
    case 'threadLimitPrefs': {
      const out: Record<string, string> = {}
      for (const [key, value] of Object.entries(await store.getAllRecords(PREFS_SET))) {
        const text = prefValueOf({ [key]: value }, key)
        if ((isThreadLimitsKey(key) || key === STORY_BUDGET_KEY || key.startsWith(STORY_ORDER_PREFIX)) && text !== undefined) out[key] = text
      }
      return out as SetParts[K]
    }
    case 'autostartRecords': return parseAutostartRecords(await read(AUTOSTART_LAUNCH_SET), warn) as SetParts[K]
    case 'threadLaunches': return (await readThreadLaunches(store)) as SetParts[K]
    case 'adopted': return adoptedOf(await read(ADOPTED_SET)) as SetParts[K]
    default: return queueKeysOf(await read(START_QUEUE_SET)) as SetParts[K]
  }
}

/** The parts in `SHARED_SETS` order. */
const PART_KEYS = ['launches', 'snoozes', 'automation', 'threadRecords', 'startQueue', 'disabledRepos', 'autostartRepos', 'adopted', 'threadLimitPrefs', 'autostartRecords', 'threadLaunches'] as const
/** The index in `SHARED_SETS` of the set each part reads: both prefs parts read the `prefs` set, so they share its counter. */
const SET_INDEX = [0, 1, 2, 3, 4, 5, 5, 6, 5, 7, 8] as const

/** docketship#2744: the SHA-256 of a part's JSON, so the ledger compares two reads of a part without keeping the part's text (2.3 MB on a replica of the live hub). */
const digestOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value instanceof Map ? [...value] : value)).digest('hex')

export async function readSharedLedger(store: StateStore, warn: Warn): Promise<SharedRead> {
  const [launches, snoozes, automation, threadRecords, startQueue, disabledRepos, autostartRepos, adopted, threadLimitPrefs, autostartRecords, threadLaunches] = await Promise.all(PART_KEYS.map((key) => readSet(store, warn, key)))
  return { launches, snoozes, automation, threadRecords, startQueue, disabledRepos, autostartRepos, adopted, threadLimitPrefs, autostartRecords, threadLaunches } as SharedRead
}

const byAt = (a: AutomationRecord, b: AutomationRecord): number => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)

/** What one machine's reported ledger holds once each record has passed its schema. */
interface ParsedReport {
  /** The launches that are not `adopted` binds, in report order. */
  launches: LaunchRecord[]
  /** docketship#106: the promote launches among `launches`, found once when the report is parsed. */
  promotes: LaunchRecord[]
  /** The binds the report's `adopted` launches carry, thread id to subject key. */
  adopted: Record<string, string>
  snoozes: SnoozeRecord[]
  automation: AutomationRecord[]
}

/**
 * docketship#2821: the parse of each reported ledger, keyed by the report object. The agent link keeps one object per report until the machine sends a different one,
 * so a merge that a shared-set write triggered finds every unchanged report here and runs no schema on it. A weak key lets a replaced report's parse go with it.
 * A record that fails its schema warns once, when its report is first parsed.
 */
const parsedReports = new WeakMap<ReportedLedger, ParsedReport>()

function parsedReport(report: ReportedLedger, warn: Warn): ParsedReport {
  const held = parsedReports.get(report)
  if (held !== undefined) return held
  const parsed: ParsedReport = { launches: [], promotes: [], adopted: {}, snoozes: [], automation: [] }
  for (const raw of report.launches) {
    const result = LaunchRecordSchema.safeParse(raw)
    if (!result.success) warn(`hub: reported launch skipped: ${result.error.message.slice(0, 200)}`)
    else {
      // docketship#2935: a record the schema left as it was is kept as reported, not as a second copy.
      const launch = reuseIfUnchanged(raw, result.data)
      if (launch.kind === 'adopted') parsed.adopted[launch.threadId] = launch.subjectKey
      else {
        parsed.launches.push(launch)
        if (isPromoteLaunch(launch)) parsed.promotes.push(launch)
      }
    }
  }
  for (const raw of report.snoozes) {
    const result = SnoozeRecordSchema.safeParse(raw)
    if (result.success) parsed.snoozes.push(reuseIfUnchanged(raw, result.data))
    else warn(`hub: reported snooze skipped: ${result.error.message.slice(0, 200)}`)
  }
  for (const raw of report.automation) {
    const result = AutomationRecordSchema.safeParse(raw)
    if (result.success) parsed.automation.push(reuseIfUnchanged(raw, result.data))
    else warn(`hub: reported automation record skipped: ${result.error.message.slice(0, 200)}`)
  }
  parsedReports.set(report, parsed)
  return parsed
}

/** docketship#106: the promote launches of one shared read, found once per read; a merge of the same read again filters this short list, not every shared launch. */
const sharedPromotes = new WeakMap<readonly SharedLaunch[], readonly SharedLaunch[]>()

function sharedPromotesOf(launches: readonly SharedLaunch[]): readonly SharedLaunch[] {
  const held = sharedPromotes.get(launches)
  if (held !== undefined) return held
  const found = launches.filter(isPromoteLaunch)
  sharedPromotes.set(launches, found)
  return found
}

/**
 * The ledger `deriveRows` reads: the machines' picker.db reports as the local ledger, with the shared store's records layered over them. Foreign launches are the shared launches whose thread no machine reports as its own launch; with a
 * store read, the store's snoozes are the source; shared automation records the machines lack (by command id) join the list, oldest first.
 */
export function mergeLedger(reports: readonly ReportedLedger[], shared: SharedRead | undefined, warn: (message: string) => void): LedgerSnapshot {
  const launches: LaunchRecord[] = []
  const adopted: Record<string, string> = {}
  const snoozes = new Map<string, SnoozeRecord>()
  const automation: AutomationRecord[] = []
  const promotes: LaunchRecord[] = []
  for (const report of reports) {
    const parsed = parsedReport(report, warn)
    for (const launch of parsed.launches) launches.push(launch)
    for (const launch of parsed.promotes) promotes.push(launch)
    Object.assign(adopted, parsed.adopted, report.adopted)
    for (const snooze of parsed.snoozes) snoozes.set(snooze.subjectKey, snooze)
    for (const record of parsed.automation) automation.push(record)
  }
  if (shared === undefined) {
    const merged: LedgerSnapshot = { launches, adopted, snoozes: [...snoozes.values()], automation }
    registerPromoteLaunches(merged, { local: promotes, foreign: [] })
    return merged
  }
  const mine = new Set(launches.map((l) => l.threadId))
  // docketship#2292: a launch the hub recorded (owner `hub:<host>`) is the hub's own, so its row reads Starting; every other bridge's launch reads closed.
  const others = shared.launches.filter((l) => !mine.has(l.threadId))
  launches.push(...others.filter((l) => l.owner.startsWith('hub:')).map(hubLaunchOf))
  const foreign = others.filter((l) => !l.owner.startsWith('hub:')).map(foreignLaunchOf)
  const otherPromotes = sharedPromotesOf(shared.launches).filter((l) => !mine.has(l.threadId))
  promotes.push(...otherPromotes.filter((l) => l.owner.startsWith('hub:')).map(hubLaunchOf))
  const foreignPromotes = otherPromotes.filter((l) => !l.owner.startsWith('hub:')).map(foreignLaunchOf)
  const known = new Set(automation.flatMap((r) => (r.commandId === undefined ? [] : [r.commandId])))
  const extra = shared.automation.filter(([id]) => !known.has(id)).map(([, record]) => record)
  const merged: LedgerSnapshot = {
    launches,
    // A bridge's bind (picker.db, reported by its agent) wins over the shared record; the shared set fills the threads picker.db does not hold.
    adopted: { ...shared.adopted, ...adopted },
    snoozes: shared.snoozes,
    automation: extra.length === 0 ? automation : [...automation, ...extra].sort(byAt),
    ...(foreign.length === 0 ? {} : { foreign }),
    ...(shared.threadLaunches === undefined || shared.threadLaunches.length === 0 ? {} : { threadLaunches: shared.threadLaunches }),
  }
  registerPromoteLaunches(merged, { local: promotes, foreign: foreignPromotes })
  return merged
}

export interface HubLedgerDeps {
  /** The bridge's store through `readOnlyView`; absent: the ledger is the machines' reports alone. */
  shared?: StateStore
  reported(): ReportedMachine[]
  /** Moves whenever `reported()` would return something different. */
  reportedVersion(): number
  warn(message: string): void
  /** docketship#2229: runs after every read of the shared store, changed or not, with what the hub holds; a throw warns. The hub prunes dead `adopted` records here. */
  afterRead?(shared: SharedRead): Promise<void>
  /** #2634: the hub store; the `launch` and `automation` records are read from its `ledger` rows instead of the shared store. #3561: a set is read again only when `changedSince('ledger', …)` names a row of it; the `ledger` table's `seq` stands in for the `recordver:` counter. #5277: the rows come from those change pages alone. Absent: the shared store holds them. */
  stored?: Pick<HubStore, 'changedSince'>
  /** #2584 P5: the clock the safety refresh and the watcher's error backoff use. Default: real timers with `Math.random`. */
  timers?: LoopTimers
}

export interface HubLedger {
  /** The merged ledger; recomputed only when a report or a shared read changed. */
  ledger(): LedgerSnapshot
  /** Moves whenever `ledger()` would return something different. */
  version(): string
  /** The other people's threads on a subject, from the shared store's `thread-records`. `deriveRows` does not read them; the page rows do. */
  threadRecordsFor(subject: string): ThreadRecord[]
  /** The subject keys waiting in the bridges' shared start queue, in launch order; empty before the first read. */
  startQueue(): string[]
  /** #2100: the repos (lowercase) the shared `repos:disabled` pref turns off; empty before the first read. A change moves `version()`. */
  disabledRepos(): readonly string[]
  /** docketship#2161: the shared `autostart:repos` allowlist (lowercase), or null when unset or not read yet. A change moves `version()`. */
  autostartRepos(): readonly string[] | null
  /** docketship#2259: the shared thread-limit prefs as stored (key to JSON text); empty before the first read. A change moves `version()`. */
  threadLimitPrefs(): Readonly<Record<string, string>>
  /** docketship#2288: every accepted autostart `start` launch of every machine, each launch once. The `autostart-launch` set names the machine that ran each; a `launch` record no launch of that set matches (a bridge's launch, or one from before the set) counts under its `owner`. */
  autostartLaunches(): readonly AutostartLaunch[]
  /** docketship#2867: true once one read of the shared store has succeeded. Before that the ledger is empty, so a runner that dedupes against it must not act. */
  loaded(): boolean
  /** Reads the shared store once. A failed read warns and keeps the last good one. */
  refresh(): Promise<void>
  /** docketship#2229: waits for a read in flight, then reads once more, so a caller that just wrote sees its own write. */
  settle(): Promise<void>
  /**
   * #2584 P5: starts a blocking read of the bridges' `ledger:changes` log that refreshes when an entry arrives, and a safety refresh every `ms` (random phase, jitter on each period) for a writer that
   * names no record in the log. Nothing polls on a short period. `stop` ends both.
   */
  start(ms: number): void
  stop(): void
}

export function createHubLedger(deps: HubLedgerDeps): HubLedger {
  let shared: SharedRead | undefined
  let autostartHeld: { from: SharedRead | undefined; list: readonly AutostartLaunch[] } | undefined
  /** The digest of each part as of its last read; compared instead of stringifying the whole ledger. */
  const partDigests: Record<string, string> = {}
  let sharedVersion = 0
  /** The sets' `recordver:` counters as of the last read; null before one, and an entry is undefined for a store that keeps no counter. */
  let counters: Array<unknown> | null = null
  /** #3561: the last `ledger` seq the stored sets' change signal read; undefined before the first read. */
  let ledgerCursor: number | undefined
  /** #3561: how many times a `launch:` and an `automation:` row of the `ledger` table moved; the stored sets' counters, in place of `recordver:`. */
  const storedVersions = { launch: 0, automation: 0 }
  /** #5277: the stored sets as of the change pages read so far; their parts are built from these, so no refresh relists a set. */
  const heldLaunches = heldStoredSet<SharedLaunch>()
  const heldAutomation = heldStoredSet<[string, AutomationRecord]>()
  const parseLaunch = (id: string, value: unknown): SharedLaunch | undefined => {
    const parsed = SharedLaunchSchema.safeParse(value)
    if (parsed.success) return parsed.data
    skip(deps.warn, 'launch', id, parsed.error)
    return undefined
  }
  const parseAutomationRow = (id: string, value: unknown): [string, AutomationRecord] | undefined => {
    const parsed = SharedAutomationSchema.safeParse(value)
    if (parsed.success) return [id, parsed.data]
    skip(deps.warn, 'automation', id, parsed.error)
    return undefined
  }
  /** Stops the safety loop; undefined while the ledger is not started. */
  let stopSafety: (() => void) | undefined
  /** The generation of the running change watcher; a watcher whose generation is no longer this one returns. */
  let watching = 0
  let reading = false
  let inflight: Promise<void> | undefined
  let held: { stamp: string; ledger: LedgerSnapshot } | undefined
  /**
   * #3561: pages the `ledger` rows with a seq above the cursor and bumps the counter of each stored set a row of it moved (a tombstone counts); returns the counters. The first call counts both sets as moved.
   * #5277: each moved row patches the held set it belongs to, so the first call (cursor 0) holds every live row and a later one reads only the rows that moved.
   */
  const storedSignal = (stored: Pick<HubStore, 'changedSince'>): Readonly<typeof storedVersions> => {
    const first = ledgerCursor === undefined
    let cursor = ledgerCursor ?? 0
    const moved = { launch: first, automation: first }
    for (;;) {
      const page = stored.changedSince('ledger', cursor, 500)
      for (const item of page.items) {
        if (item.key.startsWith('launch:')) {
          moved.launch = true
          moveHeldRow(heldLaunches, item.key.slice('launch:'.length), item, parseLaunch)
        } else if (item.key.startsWith('automation:')) {
          moved.automation = true
          moveHeldRow(heldAutomation, item.key.slice('automation:'.length), item, parseAutomationRow)
        }
      }
      cursor = page.cursor
      if (!page.more) break
    }
    ledgerCursor = cursor
    if (moved.launch) storedVersions.launch += 1
    if (moved.automation) storedVersions.automation += 1
    return storedVersions
  }
  const stamp = (): string => `${deps.reportedVersion()}.${sharedVersion}`
  const readStore = async (): Promise<void> => {
    reading = true
    try {
      // The counters are read before the sets, so a write between the two reads is seen at the next refresh. A store without a counter (undefined) is read every time.
      // #3561: a set read from the hub store (`stored`) has its counter from the `ledger` table's change log, so a refresh that moved none of its rows reads none of them.
      const moveStored = deps.stored === undefined ? undefined : storedSignal(deps.stored)
      const seen = await Promise.all(SHARED_SETS.map((set) => (moveStored !== undefined && (set === 'launch' || set === 'automation') ? moveStored[set] : deps.shared?.get(`recordver:${set}`))))
      if (shared !== undefined && counters !== null && seen.every((value, i) => typeof value === 'number' && value === counters?.[i])) return
      const store = deps.shared
      if (store === undefined) return
      // Only a set whose counter moved (or a store with none) is read and parsed again; the rest keep their last parts and digests.
      const moved = PART_KEYS.map((_, i) => shared === undefined || counters === null || typeof seen[SET_INDEX[i] ?? 0] !== 'number' || seen[SET_INDEX[i] ?? 0] !== counters[SET_INDEX[i] ?? 0])
      // #5277: a stored set's part comes from its held rows, which `storedSignal` patched; it is rebuilt only when a moved row changed its data, and is never hashed whole.
      const heldOf = (key: (typeof PART_KEYS)[number]): HeldStoredSet<unknown> | undefined => (deps.stored === undefined ? undefined : key === 'launches' ? heldLaunches : key === 'automation' ? heldAutomation : undefined)
      const reread = await Promise.all(PART_KEYS.map((key, i) => (moved[i] === true && heldOf(key) === undefined ? readSet(store, deps.warn, key) : undefined)))
      const next: Record<string, unknown> = { ...shared }
      let changed = shared === undefined
      PART_KEYS.forEach((key, i) => {
        if (moved[i] !== true) return
        const held = heldOf(key)
        if (held !== undefined) {
          if (!held.dirty && shared !== undefined) return
          next[key] = builtHeldPart(held)
          changed = true
          return
        }
        const digest = digestOf(reread[i])
        next[key] = reread[i]
        if (digest !== partDigests[key]) {
          partDigests[key] = digest
          changed = true
        }
      })
      shared = next as unknown as SharedRead
      counters = seen
      if (changed) sharedVersion += 1
    } catch (error) {
      deps.warn(`hub: the bridge's shared ledger was not read: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      reading = false
    }
  }
  const readOnce = async (): Promise<void> => {
    await readStore()
    if (shared === undefined || deps.afterRead === undefined) return
    try {
      await deps.afterRead(shared)
    } catch (error) {
      deps.warn(`hub: the adopted-record prune failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const timers = deps.timers ?? realLoopTimers
  /** The watcher on the ledger's `shared` store: a `ledger:changes` entry refreshes the ledger at once. */
  const watchChanges = async (generation: number, store: StateStore): Promise<void> => {
    let cursor: string | undefined
    let readAtStart = false
    while (watching === generation) {
      try {
        // The cursor is taken before the first wait, so an entry appended between this read and the wait is returned by it. An empty log starts from its first entry.
        cursor ??= (await store.lastCursor(LEDGER_CHANGES_LOG)) ?? LOG_FROM_START
        // Once per start, after the cursor and before the first wait: an entry appended before the cursor is in this read, one appended after it is returned by the wait.
        if (!readAtStart) {
          readAtStart = true
          if (watching !== generation) return
          await api.settle()
        }
        const entries = await store.readAfter(LEDGER_CHANGES_LOG, cursor, { waitMs: WATCH_WAIT_MS, count: 200 })
        if (watching !== generation) return
        const last = entries.at(-1)
        if (last === undefined) continue
        cursor = last.cursor
        await api.settle()
      } catch (error) {
        if (watching !== generation) return
        deps.warn(`hub: the ledger change log was not read: ${error instanceof Error ? error.message : String(error)}`)
        await new Promise<void>((resolve) => void timers.schedule(resolve, WATCH_RETRY_MS * (0.5 + timers.random())))
      }
    }
  }
  const api: HubLedger = {
    ledger() {
      const at = stamp()
      if (held === undefined || held.stamp !== at) held = { stamp: at, ledger: mergeLedger(deps.reported().flatMap((m) => (m.ledger === undefined ? [] : [m.ledger])), shared, deps.warn) }
      return held.ledger
    },
    version: stamp,
    loaded: () => shared !== undefined,
    threadRecordsFor: (subject) => shared?.threadRecords.get(subject) ?? [],
    startQueue: () => shared?.startQueue ?? [],
    disabledRepos: () => shared?.disabledRepos ?? [],
    autostartRepos: () => shared?.autostartRepos ?? null,
    threadLimitPrefs: () => shared?.threadLimitPrefs ?? {},
    autostartLaunches: () => {
      // docketship#145: the read set is replaced, never edited, so the list built from it holds until the next read replaces it.
      if (autostartHeld !== undefined && autostartHeld.from === shared) return autostartHeld.list
      const each = shared?.autostartRecords ?? []
      const seen = new Set(each.map((l) => l.threadId))
      const legacy = (shared?.launches ?? []).filter((l) => l.autostart === true && l.errorCode === null && l.kind === 'start' && !seen.has(l.threadId))
      const list = [...each, ...legacy.map((l) => ({ threadId: l.threadId, subjectKey: l.subjectKey, machine: l.owner, attemptedAt: l.attemptedAt }))]
      autostartHeld = { from: shared, list }
      return list
    },
    refresh() {
      if (deps.shared === undefined || reading) return Promise.resolve()
      inflight = readOnce()
      return inflight
    },
    async settle() {
      await inflight
      await this.refresh()
    },
    start(ms) {
      if (stopSafety !== undefined || deps.shared === undefined || ms <= 0) return
      stopSafety = createLoopStarter(timers)(() => api.refresh(), ms)
      watching += 1
      const generation = watching
      void watchChanges(generation, deps.shared)
    },
    stop() {
      stopSafety?.()
      stopSafety = undefined
      // A new generation ends the watcher's loop at its next return; the blocking read in flight resolves on its own wait and is ignored.
      watching += 1
    },
  }
  return api
}
