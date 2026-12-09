import { ThreadSchema, type AgentLinkThread } from '@docketship/contracts'
import { z } from 'zod'
import { reuseIfUnchanged } from '../../../src/core/reuse-parsed.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import type { ReportedMachine } from './agent-link.ts'

/** A thread plus the machine whose agent holds it. `stale` is true while the machine's new agent process has not yet sent its snapshot. */
export interface HeldThread extends AgentLinkThread {
  machineId: string
  stale: boolean
}

/** A non-enumerable key on a held thread: spread, `Object.keys` and JSON do not see it, so the thread reports the same fields as before. */
const SOURCE = Symbol('docketship.heldThreadSource')

/**
 * docketship#3014: the thread record the state store built `held` from, which stays the same object while the thread is unchanged. Undefined for a held thread another store or a test built.
 * The link lives on the held thread itself: a WeakMap of 4,743 held threads keeps its table's capacity (about 0.2 MB) after the threads are collected.
 */
export const sourceThreadOf = (held: HeldThread): AgentLinkThread | undefined => (held as { [SOURCE]?: AgentLinkThread })[SOURCE]

/** What the hub holds for one machine. `lastSeq` is the newest `snapshot` or `changes` seq applied. */
export interface MachineState {
  bootId: string
  lastSeq: number
  /** True from a hello with a new bootId until that boot's snapshot arrives; the threads are the previous boot's. */
  stale: boolean
  threads: readonly AgentLinkThread[]
}

/** A machine's state without its threads. */
type MachineMeta = Omit<MachineState, 'threads'> & {
  /** Milliseconds since the epoch at which the machine's agent lost its connection or was first found without one; null while connected. */
  disconnectedAt: number | null
}

/** Where the hub keeps the threads each agent reports. Every method is async because production backs it with the StateStore. */
export interface ThreadStore {
  machine(machineId: string): Promise<MachineState | undefined>
  /** The machine's boot, seq and stale flag, read without its threads. */
  meta(machineId: string): Promise<MachineMeta | undefined>
  /** Every machine the store holds. */
  machineIds(): Promise<string[]>
  /** Records when the machine lost its connection (`at`), or that it is connected again (null). A disconnected machine's threads list as stale. Does nothing for an unknown machine. */
  setDisconnected(machineId: string, at: number | null): Promise<void>
  /** Drops a machine and all its threads. */
  forget(machineId: string): Promise<void>
  /** Replaces a machine's state and threads. */
  replace(machineId: string, state: MachineState): Promise<void>
  /**
   * #2066: records the machine's boot, seq and stale flag (and that it is connected) without reading or rewriting its threads; with `keep`, first drops every thread whose id is not in it.
   * Creates the machine when it is unknown.
   */
  retain(machineId: string, meta: { bootId: string; lastSeq: number; stale: boolean }, keep?: ReadonlySet<string>): Promise<void>
  /** Upserts `threads`, drops `removedThreadIds` and records `seq`. Does nothing for an unknown machine. */
  apply(machineId: string, change: { seq: number; threads: readonly AgentLinkThread[]; removedThreadIds: readonly string[] }): Promise<void>
  /** Every held thread, across machines. */
  all(): Promise<HeldThread[]>
  /** Every machine's copy of `threadId`; more than one entry means two machines report the same id. */
  findAll(threadId: string): Promise<HeldThread[]>
  /** Keeps a machine's last `registry` report (repos and ledger), so a hub restart does not start from an empty picture of the machine. */
  saveReport(report: ReportedMachine): Promise<void>
  /** Every machine's saved report. */
  reports(): Promise<ReportedMachine[]>
  /** Counts this store's writes (`replace` and `apply`); equal values from two reads mean no write between them. Per process: a second process writing the same backing store does not move it. */
  version(): number
}

export type StoreWithoutVersion = Omit<ThreadStore, 'version'>

/** Adds the write counter to a store: every `replace` and `apply` that resolves bumps it. */
export const counted = (inner: StoreWithoutVersion): ThreadStore => {
  let writes = 0
  return {
    ...inner,
    async replace(machineId, state) {
      await inner.replace(machineId, state)
      writes += 1
    },
    async apply(machineId, change) {
      await inner.apply(machineId, change)
      writes += 1
    },
    async retain(machineId, meta, keep) {
      await inner.retain(machineId, meta, keep)
      writes += 1
    },
    async forget(machineId) {
      await inner.forget(machineId)
      writes += 1
    },
    async setDisconnected(machineId, at) {
      await inner.setDisconnected(machineId, at)
      writes += 1
    },
    version: () => writes,
  }
}

export function createMemoryThreadStore(): ThreadStore {
  return counted(memoryThreadStore())
}

function memoryThreadStore(): StoreWithoutVersion {
  const machines = new Map<string, { bootId: string; lastSeq: number; stale: boolean; threads: Map<string, AgentLinkThread>; disconnectedAt: number | null }>()
  const savedReports = new Map<string, ReportedMachine>()
  const held = (machineId: string, stale: boolean, threads: Iterable<AgentLinkThread>): HeldThread[] => [...threads].map((thread) => ({ ...thread, machineId, stale }))
  return {
    async machine(machineId) {
      const state = machines.get(machineId)
      return state === undefined ? undefined : { bootId: state.bootId, lastSeq: state.lastSeq, stale: state.stale, threads: [...state.threads.values()] }
    },
    async meta(machineId) {
      const state = machines.get(machineId)
      return state === undefined ? undefined : { bootId: state.bootId, lastSeq: state.lastSeq, stale: state.stale, disconnectedAt: state.disconnectedAt }
    },
    async setDisconnected(machineId, at) {
      const state = machines.get(machineId)
      if (state !== undefined) state.disconnectedAt = at
    },
    async machineIds() {
      return [...machines.keys()]
    },
    async forget(machineId) {
      machines.delete(machineId)
      savedReports.delete(machineId)
    },
    async saveReport(report) {
      savedReports.set(report.machineId, structuredClone(report))
    },
    async reports() {
      return [...savedReports.values()].map((report) => structuredClone(report))
    },
    async replace(machineId, state) {
      machines.set(machineId, { bootId: state.bootId, lastSeq: state.lastSeq, stale: state.stale, threads: new Map(state.threads.map((thread) => [thread.threadId, thread])), disconnectedAt: null })
    },
    async retain(machineId, meta, keep) {
      const state = machines.get(machineId) ?? { bootId: meta.bootId, lastSeq: meta.lastSeq, stale: meta.stale, threads: new Map<string, AgentLinkThread>(), disconnectedAt: null }
      if (keep !== undefined) for (const id of [...state.threads.keys()]) if (!keep.has(id)) state.threads.delete(id)
      machines.set(machineId, { ...state, bootId: meta.bootId, lastSeq: meta.lastSeq, stale: meta.stale, disconnectedAt: null })
    },
    async apply(machineId, change) {
      const state = machines.get(machineId)
      if (state === undefined) return
      for (const thread of change.threads) state.threads.set(thread.threadId, thread)
      for (const id of change.removedThreadIds) state.threads.delete(id)
      state.lastSeq = change.seq
    },
    async all() {
      return [...machines.entries()].flatMap(([machineId, state]) => held(machineId, state.stale || state.disconnectedAt !== null, state.threads.values()))
    },
    async findAll(threadId) {
      return [...machines.entries()].flatMap(([machineId, state]) => {
        const thread = state.threads.get(threadId)
        return thread === undefined ? [] : held(machineId, state.stale || state.disconnectedAt !== null, [thread])
      })
    },
  }
}

const MACHINES_SET = 'hub:machines'
/** The set of each machine's last report, as the thread store names it (the hub's prefixed store puts `hub:` in front). */
const REPORTS_SET = 'hub:reports'
const LedgerRecords = z.array(z.record(z.string(), z.unknown()))
const ReportSchema = z.object({
  machineId: z.string(),
  registry: z.array(z.string()),
  ledger: z.object({ launches: LedgerRecords, adopted: z.record(z.string(), z.string()), snoozes: LedgerRecords, automation: LedgerRecords }).optional(),
})
const threadsSet = (machineId: string): string => `hub:threads:${machineId}`
const MachineRecordSchema = z.object({ bootId: z.string(), lastSeq: z.number().int().nonnegative(), stale: z.boolean(), disconnectedAt: z.number().nullable().default(null) })

/**
 * A ThreadStore over the repo's StateStore record sets: one set `hub:machines` (machineId to boot, seq and stale flag)
 * and one set `hub:threads:<machineId>` per machine (threadId to thread). A hub restart reads both back.
 */
export function createStateThreadStore(state: StateStore, warn: (message: string) => void = () => undefined): ThreadStore {
  return counted(stateThreadStore(state, warn))
}

/** What a machine's record holds, as `hub:machines` stores it. */
export type MachineRecord = z.infer<typeof MachineRecordSchema>

/**
 * The machine side of a state-store thread store: each machine's boot, seq, stale flag and disconnect time (`hub:machines`) and its saved report (`hub:reports`). A store that keeps a machine's threads
 * elsewhere (`hub-thread-store.ts` keeps them in the hub's SQLite store) builds on it.
 */
export function machineRecords(state: StateStore, warn: (message: string) => void) {
  const read = async (machineId: string): Promise<MachineRecord | undefined> => {
    const record = (await state.getRecords(MACHINES_SET, [machineId]))[machineId]
    return record === undefined ? undefined : MachineRecordSchema.parse(record)
  }
  return {
    read,
    stale: (record: MachineRecord): boolean => record.stale || record.disconnectedAt !== null,
    parse: (value: unknown): MachineRecord => MachineRecordSchema.parse(value),
    write: (machineId: string, record: MachineRecord): Promise<void> => state.putRecords(MACHINES_SET, { [machineId]: record }),
    async setDisconnected(machineId: string, at: number | null): Promise<void> {
      const record = await read(machineId)
      if (record !== undefined) await state.putRecords(MACHINES_SET, { [machineId]: { ...record, disconnectedAt: at } })
    },
    async machineIds(): Promise<string[]> {
      return Object.keys(await state.getAllRecords(MACHINES_SET))
    },
    all: (): Promise<Record<string, unknown>> => state.getAllRecords(MACHINES_SET),
    /** Drops the machine's record and saved report. */
    async drop(machineId: string): Promise<void> {
      await state.deleteRecords(MACHINES_SET, [machineId])
      await state.deleteRecords(REPORTS_SET, [machineId])
    },
    async saveReport(report: ReportedMachine): Promise<void> {
      await state.putRecords(REPORTS_SET, { [report.machineId]: report })
    },
    async reports(): Promise<ReportedMachine[]> {
      // One record that does not parse is skipped and logged; the other machines' reports still load.
      return Object.entries(await state.getAllRecords(REPORTS_SET)).flatMap(([id, value]) => {
        const parsed = ReportSchema.safeParse(value)
        if (!parsed.success) {
          warn(`hub: saved report of ${id} skipped: ${parsed.error.message.slice(0, 200)}`)
          return []
        }
        return [{ machineId: parsed.data.machineId, registry: parsed.data.registry, ...(parsed.data.ledger === undefined ? {} : { ledger: parsed.data.ledger }) }]
      })
    },
  }
}

function stateThreadStore(state: StateStore, warn: (message: string) => void): StoreWithoutVersion {
  const machines = machineRecords(state, warn)
  const readMachine = machines.read
  const staleOf = machines.stale
  // docketship#2744: the hub's store hands out the same frozen record until a write replaces it (`shareDecoded`), so a record parsed once is not parsed again.
  // A store that returns fresh copies misses every time and parses as before.
  const parsed = new WeakMap<object, AgentLinkThread>()
  const parseThread = (value: unknown): AgentLinkThread => {
    if (typeof value !== 'object' || value === null) return ThreadSchema.parse(value)
    const held = parsed.get(value)
    if (held !== undefined) return held
    // docketship#2935: the record itself when the parse changed nothing, so the thread is held once.
    const thread = reuseIfUnchanged(value, ThreadSchema.parse(value))
    parsed.set(value, thread)
    return thread
  }
  // docketship#2787: the hub's store hands every read of an unchanged set the same frozen object, so the parsed list of that object is kept with it. A store that returns a fresh object each read misses and parses as before.
  const lists = new WeakMap<object, readonly AgentLinkThread[]>()
  const readThreads = async (machineId: string): Promise<AgentLinkThread[]> => {
    const records = await state.getAllRecords(threadsSet(machineId))
    const held = lists.get(records)
    if (held !== undefined) return [...held]
    const threads = Object.values(records).map(parseThread)
    if (Object.isFrozen(records)) lists.set(records, threads)
    return [...threads]
  }
  // docketship#3014: a held thread is built for the read that asks and kept by no one here. Keeping one per thread was a second copy of each record (about 1 MB for 4,743 threads).
  // `sourceThreadOf` names the record a copy was built from, so a reader that caches per thread (`threadFactsOf`) keys its cache on the record, which outlives the copy.
  const withMachine = (machineId: string, stale: boolean, threads: AgentLinkThread[]): HeldThread[] =>
    threads.map((thread) => {
      const held = { ...thread, machineId, stale }
      Object.defineProperty(held, SOURCE, { value: thread })
      return held
    })
  return {
    async machine(machineId) {
      const record = await readMachine(machineId)
      return record === undefined ? undefined : { bootId: record.bootId, lastSeq: record.lastSeq, stale: record.stale, threads: await readThreads(machineId) }
    },
    async meta(machineId) {
      return readMachine(machineId)
    },
    setDisconnected: machines.setDisconnected,
    machineIds: machines.machineIds,
    async forget(machineId) {
      await state.deleteRecords(threadsSet(machineId), Object.keys(await state.getAllRecords(threadsSet(machineId))))
      await machines.drop(machineId)
    },
    saveReport: machines.saveReport,
    reports: machines.reports,
    async replace(machineId, next) {
      const keep = new Set(next.threads.map((t) => t.threadId))
      const dropped = Object.keys(await state.getAllRecords(threadsSet(machineId))).filter((id) => !keep.has(id))
      await state.deleteRecords(threadsSet(machineId), dropped)
      await state.putRecords(threadsSet(machineId), Object.fromEntries(next.threads.map((t) => [t.threadId, t])))
      await machines.write(machineId, { bootId: next.bootId, lastSeq: next.lastSeq, stale: next.stale, disconnectedAt: null })
    },
    async retain(machineId, meta, keep) {
      if (keep !== undefined) {
        const dropped = Object.keys(await state.getAllRecords(threadsSet(machineId))).filter((id) => !keep.has(id))
        await state.deleteRecords(threadsSet(machineId), dropped)
      }
      await machines.write(machineId, { bootId: meta.bootId, lastSeq: meta.lastSeq, stale: meta.stale, disconnectedAt: null })
    },
    async apply(machineId, change) {
      const record = await readMachine(machineId)
      if (record === undefined) return
      await state.deleteRecords(threadsSet(machineId), [...change.removedThreadIds])
      await state.putRecords(threadsSet(machineId), Object.fromEntries(change.threads.map((t) => [t.threadId, t])))
      await machines.write(machineId, { ...record, lastSeq: change.seq })
    },
    async all() {
      const held = await machines.all()
      const parts = await Promise.all(Object.entries(held).map(async ([machineId, value]) => withMachine(machineId, staleOf(machines.parse(value)), await readThreads(machineId))))
      return parts.flat()
    },
    async findAll(threadId) {
      const held = await machines.all()
      const parts = await Promise.all(
        Object.entries(held).map(async ([machineId, value]) => {
          const thread = (await state.getRecords(threadsSet(machineId), [threadId]))[threadId]
          return thread === undefined ? [] : withMachine(machineId, staleOf(machines.parse(value)), [ThreadSchema.parse(thread)])
        }),
      )
      return parts.flat()
    },
  }
}
