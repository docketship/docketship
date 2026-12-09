// docketship#3446: parks a thread that has waited on the owner's answer past `limits.total.parkAfterMinutes`.
// T3 keeps a run at `running` while it waits on an AskUserQuestion, so the thread's Claude process sits idle (261 to 274 MB RSS each on the hub machine, 2026-11-13) and holds a slot.
// The pass stores the pending question (and its typed ask, when the thread sent one) as a `park-waiting` record, interrupts the run so the process exits, and journals `rule.park-waiting`.
// `overlay` gives a parked thread its question back in `link.list()`, so the rows, the needs-you card and the automation rules read it as still asking (no settle, no nudge).
// The record ends when the thread starts a new run (its answer arrived) or closes. This module owns no timer; serve.ts runs `pass` on a loop and after each agent report.
import type { AgentLinkThread } from '@docketship/contracts'
import type { RecordSets } from '../../../src/state/state-store.ts'
import type { Journal } from './journal.ts'
import type { HeldThread } from './thread-store.ts'

const PARK_SET = 'park-waiting'

/** What the hub keeps of one parked thread. `ordinal` is the thread's newest run when it was parked; a run with a higher ordinal ends the record. */
interface ParkRecord {
  threadId: string
  machineId: string
  ordinal: number
  /** The pending question's text, as T3 reported it. */
  question: string
  /** When T3 opened the pending request (the agent's `openUserInput.askedAt`). */
  askedAt: string
  /** The request's AskUserQuestion questions with their options (docketship#3629); absent when the request carried none or the record predates the field. */
  questions?: NonNullable<AgentLinkThread['openUserInput']>['questions']
  /** The typed `docketship_ask` the thread sent with the question; null when it sent none. */
  ask: NonNullable<AgentLinkThread['openAsk']> | null
  parkedAt: string
}

export interface ParkWaitingOptions {
  /** Every held thread, through the link's overlay (a parked thread shows its question). */
  threads: () => Promise<readonly HeldThread[]>
  /** Sends `interrupt` to the machine holding the thread. */
  interrupt: (threadId: string) => Promise<unknown>
  /** Minutes a question may wait; 0 or less turns parking off. Read on each pass, so a Settings change applies at once. */
  minutes: () => number
  store: Pick<RecordSets, 'putRecords' | 'deleteRecords' | 'getAllRecords'>
  journal?: Pick<Journal, 'append'> | undefined
  subjectOf: (threadId: string) => string | undefined
  now: () => Date
  /** Runs after the set of parked threads changed. */
  onChange: () => void
  log: (message: string) => void
}

export interface ParkWaiting {
  /** Reads the saved records. Call once before the hub listens; `pass` calls it when it has not run. */
  load(): Promise<void>
  /** Parks each thread past the timeout and ends the records of threads that ran again or closed. Resolves with the number parked. Never throws. */
  pass(): Promise<number>
  /** The thread with its parked question restored, or the same object when the thread is not parked. */
  overlay<T extends AgentLinkThread>(thread: T): T
  /** True while `thread` is parked: a record exists for its newest run. */
  isParked(thread: Pick<AgentLinkThread, 'threadId' | 'runs'>): boolean
  /** Moves whenever the set of parked threads changes. */
  version(): number
}

const newestRun = (thread: Pick<AgentLinkThread, 'runs'>): AgentLinkThread['runs'][number] | undefined => [...thread.runs].sort((a, b) => b.ordinal - a.ordinal)[0]
const closed = (t: AgentLinkThread): boolean => t.settledAt !== null || t.archivedAt !== null || t.deletedAt !== null
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function createParkWaiting(options: ParkWaitingOptions): ParkWaiting {
  const records = new Map<string, ParkRecord>()
  let version = 0
  let loaded: Promise<void> | undefined
  let running: Promise<number> | undefined
  let again = false

  const isParked: ParkWaiting['isParked'] = (thread) => {
    const record = records.get(thread.threadId)
    return record !== undefined && record.ordinal === newestRun(thread)?.ordinal
  }

  const load = (): Promise<void> => {
    loaded ??= options.store.getAllRecords(PARK_SET).then(
      (saved) => {
        for (const [id, value] of Object.entries(saved)) {
          const record = value as Partial<ParkRecord>
          if (typeof record.threadId === 'string' && typeof record.ordinal === 'number' && typeof record.question === 'string' && typeof record.askedAt === 'string') records.set(id, record as ParkRecord)
        }
        version += 1
      },
      (error: unknown) => {
        loaded = undefined
        options.log(`park-waiting: the saved records were not read: ${errorText(error)}`)
      },
    )
    return loaded
  }

  const journal = async (record: ParkRecord, ageMinutes: number, minutes: number, first: boolean): Promise<void> => {
    if (options.journal === undefined) return
    try {
      await options.journal.append({
        threadId: record.threadId,
        subject: options.subjectOf(record.threadId) ?? record.threadId,
        kind: 'rule.park-waiting',
        source: 'park',
        at: options.now().toISOString(),
        durationMs: 0,
        inputs: { askedAt: record.askedAt, requestAgeMinutes: ageMinutes, parkAfterMinutes: minutes, ordinal: record.ordinal, typedAsk: record.ask !== null, backfill: first },
        output: {},
        outcome: 'parked',
      })
    } catch (error) {
      options.log(`park-waiting: the event for ${record.threadId} was not written: ${errorText(error)}`)
    }
  }

  let firstPass = true
  async function once(): Promise<number> {
    await load()
    const threads = await options.threads()
    const minutes = options.minutes()
    const nowMs = options.now().getTime()
    const backfill = firstPass
    firstPass = false
    let parked = 0
    const ended: string[] = []
    const seen = new Set<string>()
    for (const thread of threads) {
      seen.add(thread.threadId)
      const record = records.get(thread.threadId)
      const run = newestRun(thread)
      if (record !== undefined && (closed(thread) || run === undefined || run.ordinal > record.ordinal)) {
        ended.push(thread.threadId)
        continue
      }
      if (minutes <= 0 || record !== undefined || thread.stale || closed(thread) || thread.relationshipToParent === 'subagent') continue
      const request = thread.openUserInput
      if (run?.status !== 'running' || request === null || request === undefined) continue
      const ageMs = nowMs - Date.parse(request.askedAt)
      if (!(ageMs >= minutes * 60_000)) continue
      const next: ParkRecord = { threadId: thread.threadId, machineId: thread.machineId, ordinal: run.ordinal, question: request.text, askedAt: request.askedAt, ...(request.questions === undefined ? {} : { questions: request.questions }), ask: thread.openAsk ?? null, parkedAt: options.now().toISOString() }
      // The question is saved before the run stops, so no moment has a stopped run and no stored question.
      try {
        await options.store.putRecords(PARK_SET, { [next.threadId]: next })
        records.set(next.threadId, next)
        version += 1
        await options.interrupt(next.threadId)
      } catch (error) {
        records.delete(next.threadId)
        version += 1
        await options.store.deleteRecords(PARK_SET, [next.threadId]).catch(() => 0)
        options.log(`park-waiting: ${thread.threadId} was not parked: ${errorText(error)}`)
        continue
      }
      parked += 1
      await journal(next, Math.floor(ageMs / 60_000), minutes, backfill)
    }
    // A record whose thread the agents no longer hold has nothing left to keep.
    for (const id of records.keys()) if (!seen.has(id)) ended.push(id)
    if (ended.length > 0) {
      for (const id of ended) records.delete(id)
      version += 1
      await options.store.deleteRecords(PARK_SET, ended).catch((error: unknown) => options.log(`park-waiting: ${ended.length} ended records were not deleted: ${errorText(error)}`))
    }
    if (parked > 0 || ended.length > 0) options.onChange()
    if (backfill && parked > 0) options.log(`park-waiting: the first pass parked ${parked} thread${parked === 1 ? '' : 's'}`)
    return parked
  }

  return {
    load,
    // One pass at a time: a call that arrives during a pass asks for one more when it ends, so a report that landed mid-pass is read.
    async pass() {
      if (running !== undefined) {
        again = true
        return running
      }
      let total = 0
      do {
        again = false
        running = once().catch((error: unknown) => {
          options.log(`park-waiting: ${errorText(error)}`)
          return 0
        })
        total += await running
        running = undefined
      } while (again)
      return total
    },
    overlay(thread) {
      const record = records.get(thread.threadId)
      if (record === undefined || record.ordinal !== newestRun(thread)?.ordinal) return thread
      const restored = { openUserInput: thread.openUserInput ?? { text: record.question, askedAt: record.askedAt, ...(record.questions === undefined ? {} : { questions: record.questions }) }, cancelledUserInput: null }
      return { ...thread, ...restored, ...(thread.openAsk === undefined || thread.openAsk === null ? (record.ask === null ? {} : { openAsk: record.ask }) : {}) }
    },
    isParked,
    version: () => version,
  }
}
