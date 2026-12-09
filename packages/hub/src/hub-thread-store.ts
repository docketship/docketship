// docketship#5579: a `ThreadStore` whose threads live in the hub's SQLite store and nowhere else. A thread is keyed by machine and thread id, and its data is the thread as the agent reported it.
// A machine's boot, seq, stale flag, disconnect time and saved report are machine state, not thread content: they stay in the state store (`machineRecords`), so a reconnect does not take a new seq for
// every thread. A write that fails throws: the hub store is the only copy of the threads.
import { ThreadSchema, type AgentLinkThread } from '@docketship/contracts'
import { internStrings } from '../../../src/core/intern-strings.ts'
import type { HubItem, HubStore } from '../../../src/ports/hub-store.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { counted, machineRecords, type HeldThread, type ThreadStore } from './thread-store.ts'

const threadItem = (machine: string, thread: AgentLinkThread): HubItem<'threads'> => ({ machine, threadId: thread.threadId, data: thread })

/** Rows of the `threads` change log one read pages at a time. */
const CHANGE_PAGE = 500

/** One machine's threads as the last read left them. */
interface HeldMachine {
  /** Each thread's held copy by the thread id the store keys it by. A copy stays the same object until its row changes or the machine's stale flag flips. */
  byId: Map<string, HeldThread>
  /** The stale flag the held copies carry. */
  stale: boolean
  /** The ids ascending, as `listMachine` orders them; undefined after a thread was added or removed. */
  order: string[] | undefined
  /** The held copies in `order`; undefined after any copy changed. */
  list: HeldThread[] | undefined
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

export function createHubThreadStore(state: StateStore, hub: HubStore, warn: (message: string) => void = () => undefined): ThreadStore {
  const machines = machineRecords(state, warn)
  const threadsOf = (machineId: string): AgentLinkThread[] => hub.listMachine(machineId).map((row) => ThreadSchema.parse(row.data))
  /** Removes the machine's threads whose id `keep` does not hold. */
  const dropOutside = (machine: string, keep: ReadonlySet<string>) => hub.listMachine(machine).filter((row) => !keep.has(row.threadId)).map((row) => ({ machine, threadId: row.threadId }))

  /**
   * #3586: a read after a write decodes only the `threads` rows the store's change log names since the last read (the first read pages the whole table), and every other thread keeps its held copy,
   * so a reader that caches per thread object hits. Decoding all 5,468 threads (24 MB of JSON) on each write was 47% of the live hub's main-thread CPU while threads ran.
   */
  const held = new Map<string, HeldMachine>()
  /** The `threads` seq the held copies reflect; 0 before the first read. */
  let cursor = 0
  /** The last list: `version` is undefined when a write landed while it was read, and `parts` are the per-machine lists it joined. */
  let last: { version: number | undefined; parts: HeldThread[][]; threads: HeldThread[] } | undefined
  let version: () => number = () => 0

  const machineOf = (machineId: string): HeldMachine => {
    const known = held.get(machineId)
    if (known !== undefined) return known
    const made: HeldMachine = { byId: new Map(), stale: false, order: undefined, list: undefined }
    held.set(machineId, made)
    return made
  }

  /** The machine and thread id of a change-log key (`<machine>/<threadId>`). A machine id may hold a `/`, so a live row splits at its own thread id and a tombstone at the longest known machine. */
  const splitKey = (key: string, known: readonly string[], threadId: string | undefined): [string, string] => {
    if (threadId !== undefined && key.endsWith(`/${threadId}`)) return [key.slice(0, key.length - threadId.length - 1), threadId]
    let machine: string | undefined
    for (const id of known) if (key.startsWith(`${id}/`) && (machine === undefined || id.length > machine.length)) machine = id
    if (machine !== undefined) return [machine, key.slice(machine.length + 1)]
    const slash = key.indexOf('/')
    return [key.slice(0, slash), key.slice(slash + 1)]
  }

  /** Applies each `threads` row written after `cursor` to the held copies. A page parses whole before it applies, so a row that fails the schema throws with nothing of its page applied, as the whole read did. */
  const catchUp = (known: readonly string[]): void => {
    for (;;) {
      const page = hub.changedSince('threads', cursor, CHANGE_PAGE)
      const rows = page.items.map((item) => ({ key: item.key, thread: item.deleted ? undefined : ThreadSchema.parse(internStrings(item.data)) }))
      for (const { key, thread } of rows) {
        const [machineId, threadId] = splitKey(key, known, thread?.threadId)
        const machine = thread === undefined ? held.get(machineId) : machineOf(machineId)
        if (machine === undefined) continue
        if (thread === undefined) {
          if (!machine.byId.delete(threadId)) continue
          machine.order = undefined
        } else {
          if (!machine.byId.has(threadId)) machine.order = undefined
          machine.byId.set(threadId, { ...thread, machineId, stale: machine.stale })
        }
        machine.list = undefined
      }
      cursor = page.cursor
      if (!page.more) return
    }
  }

  /** One machine's held copies in id order, each carrying `stale`. */
  const listOf = (machineId: string, stale: boolean): HeldThread[] => {
    const machine = machineOf(machineId)
    if (machine.stale !== stale) {
      machine.stale = stale
      for (const [id, thread] of machine.byId) machine.byId.set(id, { ...thread, stale })
      machine.list = undefined
    }
    if (machine.list !== undefined) return machine.list
    const order = machine.order ?? [...machine.byId.keys()].sort(byText)
    const list: HeldThread[] = []
    for (const id of order) {
      const thread = machine.byId.get(id)
      if (thread !== undefined) list.push(thread)
    }
    machine.order = order
    machine.list = list
    return list
  }

  const all = async (): Promise<HeldThread[]> => {
    const at = version()
    if (last !== undefined && last.version === at) return last.threads
    const ids = await machines.machineIds()
    const listed: Array<[string, boolean]> = []
    for (const machineId of ids) {
      const record = await machines.read(machineId)
      if (record !== undefined) listed.push([machineId, machines.stale(record)])
    }
    // From here to the return nothing awaits, so two reads in flight cannot interleave their catch-ups.
    catchUp([...new Set([...held.keys(), ...ids])])
    const parts = listed.map(([machineId, stale]) => listOf(machineId, stale))
    const previous = last
    const same = previous !== undefined && previous.parts.length === parts.length && parts.every((part, i) => part === previous.parts[i])
    const threads = same ? previous.threads : parts.flat()
    // A write that landed while the machines were read moved the version; the list is then not held at it, and the next read catches up again.
    last = { version: version() === at ? at : undefined, parts, threads }
    return threads
  }

  const store = counted({
    async machine(machineId) {
      const record = await machines.read(machineId)
      return record === undefined ? undefined : { bootId: record.bootId, lastSeq: record.lastSeq, stale: record.stale, threads: threadsOf(machineId) }
    },
    meta: machines.read,
    machineIds: machines.machineIds,
    setDisconnected: machines.setDisconnected,
    saveReport: machines.saveReport,
    reports: machines.reports,
    all,
    findAll: async (threadId) => (await all()).filter((thread) => thread.threadId === threadId),
    async forget(machineId) {
      hub.remove('threads', dropOutside(machineId, new Set()))
      await machines.drop(machineId)
    },
    async replace(machineId, next) {
      hub.transaction((tx) => {
        tx.remove('threads', dropOutside(machineId, new Set(next.threads.map((thread) => thread.threadId))))
        tx.upsert('threads', next.threads.map((thread) => threadItem(machineId, thread)))
      })
      await machines.write(machineId, { bootId: next.bootId, lastSeq: next.lastSeq, stale: next.stale, disconnectedAt: null })
    },
    async retain(machineId, meta, keep) {
      if (keep !== undefined) hub.remove('threads', dropOutside(machineId, keep))
      await machines.write(machineId, { bootId: meta.bootId, lastSeq: meta.lastSeq, stale: meta.stale, disconnectedAt: null })
    },
    async apply(machineId, change) {
      const record = await machines.read(machineId)
      if (record === undefined) return
      hub.transaction((tx) => {
        tx.remove('threads', change.removedThreadIds.map((threadId) => ({ machine: machineId, threadId })))
        tx.upsert('threads', change.threads.map((thread) => threadItem(machineId, thread)))
      })
      await machines.write(machineId, { ...record, lastSeq: change.seq })
    },
  })
  version = store.version
  return store
}
