// docketship#5026: each Claude thread's usage with who started it. One record per thread id in the `thread-usage` record set: the thread's starter, the machine and T3 instance it ran
// on, and its turns. A turn the agent reports twice (it repeats a turn until the hub stores it) is kept once, by turn id. Every write drops the turns older than 15 days on every
// thread and removes a thread left with none; the reserve reads 14 days (`OWNER_WINDOW_DAYS`) and the extra day keeps a turn at the 14-day edge from vanishing between reads.
import type { RecordSets } from '../state/state-store.js'
import type { StartedBy, ThreadUsageRecord } from './owner-reserve.js'

export const THREAD_USAGE_SET = 'thread-usage'
const THREAD_USAGE_RETENTION_MS = 15 * 86_400_000

/** One turn as an agent reports it (`ThreadUsageTurnSchema` in `@docketship/contracts`). */
interface ReportedTurn {
  id: string
  threadId: string
  instanceId: string
  at: string
  tokens: number
}

interface ThreadUsageStore {
  /** Merges `turns` (reported by `machineId`) into their threads' records, then trims every record against `now`. `startedByOf` names each thread's starter. Rejects when the store write fails. */
  record(machineId: string, turns: readonly ReportedTurn[], startedByOf: (threadId: string) => StartedBy, now: Date): Promise<void>
  /** Every stored thread, ordered by thread id. */
  read(): Promise<ThreadUsageRecord[]>
}

const isTurn = (value: unknown): value is ThreadUsageRecord['turns'][number] => typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string' && 'at' in value && typeof value.at === 'number' && 'tokens' in value && typeof value.tokens === 'number'
const isRecord = (value: unknown): value is Omit<ThreadUsageRecord, 'threadId'> =>
  typeof value === 'object' && value !== null && 'startedBy' in value && (value.startedBy === 'owner' || value.startedBy === 'automation') && 'machineId' in value && typeof value.machineId === 'string' && 'instanceId' in value && typeof value.instanceId === 'string' && 'turns' in value && Array.isArray(value.turns) && value.turns.every(isTurn)

export function createThreadUsageStore(records: Pick<RecordSets, 'getAllRecords' | 'putRecords' | 'deleteRecords'>): ThreadUsageStore {
  const load = async (): Promise<Map<string, Omit<ThreadUsageRecord, 'threadId'>>> =>
    new Map(Object.entries(await records.getAllRecords(THREAD_USAGE_SET)).flatMap(([id, value]) => (isRecord(value) ? [[id, value] as const] : [])))
  return {
    async record(machineId, turns, startedByOf, now) {
      const held = await load()
      const changed: Record<string, Omit<ThreadUsageRecord, 'threadId'>> = {}
      const cutoff = now.getTime() - THREAD_USAGE_RETENTION_MS
      for (const turn of turns) {
        const base = changed[turn.threadId] ?? held.get(turn.threadId)
        const at = Date.parse(turn.at)
        if (Number.isNaN(at)) continue
        const known = base?.turns ?? []
        const existingIdx = known.findIndex((t) => t.id === turn.id)
        const kept =
          existingIdx >= 0
            ? known[existingIdx]?.tokens === turn.tokens && known[existingIdx]?.at === at
              ? known
              : known.map((t, i) => (i === existingIdx ? { id: turn.id, at, tokens: turn.tokens } : t)).sort((a, b) => a.at - b.at)
            : [...known, { id: turn.id, at, tokens: turn.tokens }].sort((a, b) => a.at - b.at)
        // A thread classified as automation stays automation: a later read of the ledger that no longer lists its launch must not turn it into the owner's.
        const startedBy: StartedBy = base?.startedBy === 'automation' ? 'automation' : startedByOf(turn.threadId)
        changed[turn.threadId] = { startedBy, machineId, instanceId: turn.instanceId, turns: kept }
        held.set(turn.threadId, changed[turn.threadId] as Omit<ThreadUsageRecord, 'threadId'>)
      }
      const gone: string[] = []
      for (const [id, record] of held) {
        const kept = record.turns.filter((t) => t.at >= cutoff)
        if (kept.length === record.turns.length) continue
        if (kept.length === 0) {
          gone.push(id)
          delete changed[id]
        } else changed[id] = { ...record, turns: kept }
      }
      if (Object.keys(changed).length > 0) await records.putRecords(THREAD_USAGE_SET, changed)
      if (gone.length > 0) await records.deleteRecords(THREAD_USAGE_SET, gone)
    },
    async read() {
      return [...(await load())].map(([threadId, record]) => ({ threadId, ...record })).sort((a, b) => a.threadId.localeCompare(b.threadId))
    },
  }
}
