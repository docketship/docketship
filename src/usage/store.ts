// #3314: each account's usage readings for 7 days. One record per account key in the `usage-readings` record set, its points sorted by time. A reading that matches the
// previous point only moves that point's `lastAt`, so cswap's refresh every ten minutes stores a point when something changed, not on every refresh. Every write trims
// the points whose newest confirmation is past 7 days, on every account, and removes an account left with none.
import type { RecordSets } from '../state/state-store.js'
import type { AccountSource, AccountUsage, UsageKind, UsageWindow } from './provider.js'

export const USAGE_READINGS_SET = 'usage-readings'
const USAGE_RETENTION_MS = 7 * 86_400_000
/** `cswap list` prints `in 3d 15h`, so one window's `resetAt` moves up to an hour between readings of the same window; a 5h window that rolls over moves it by hours. */
const RESET_TOLERANCE_MS = 3_600_000

/** One reading that differs from the one before it. `at` is when the hub first saw it, `lastAt` the newest reading that matched it (epoch ms). */
interface UsagePoint {
  at: number
  lastAt: number
  windows: UsageWindow[]
  spendUsd?: number
  remainingUsd?: number
}

/** One account as stored: its newest label and kind, and its points oldest first. */
export interface StoredAccountUsage {
  key: string
  label: string
  kind: UsageKind
  points: UsagePoint[]
  /** #3448: the machines and T3 instances that read the account, newest reading first. Absent on an account stored before T3 identity keys, which `dropLegacy` removes. */
  sources?: AccountSource[]
  /** docketship#5026: the account's launch cap, set by the hub's `latestUsage` from the owner's measured reserve (100 minus it once 14 days of thread usage exist, else 70). Never stored: `read()` leaves it out. */
  launchCap?: number
}

export interface UsageStore {
  /** Records `accounts` as read at `at`, then trims every account against `now`. Rejects when the store write fails. */
  record(accounts: readonly AccountUsage[], at: Date, now: Date): Promise<void>
  /** Every stored account, ordered by key. */
  read(): Promise<StoredAccountUsage[]>
  /**
   * #3448: deletes each `claude-subscription` account stored without `sources`: its key is a T3 instance id or a cswap key, not an identity key, so the next T3 pass rebuilds the
   * set. Answers how many accounts went and how many are left.
   */
  dropLegacy(): Promise<{ dropped: number; remaining: number }>
}

const isPoint = (value: unknown): value is UsagePoint => typeof value === 'object' && value !== null && 'at' in value && typeof value.at === 'number' && 'lastAt' in value && typeof value.lastAt === 'number' && 'windows' in value && Array.isArray(value.windows)
const isStored = (value: unknown): value is Omit<StoredAccountUsage, 'key'> =>
  typeof value === 'object' && value !== null && 'label' in value && typeof value.label === 'string' && 'kind' in value && (value.kind === 'claude-subscription' || value.kind === 'openrouter' || value.kind === 'antigravity') && 'points' in value && Array.isArray(value.points) && value.points.every(isPoint)

const sameReset = (a: string | null, b: string | null): boolean => (a === null || b === null ? a === b : Math.abs(Date.parse(a) - Date.parse(b)) <= RESET_TOLERANCE_MS)

/** True when `reading` shows what `point` shows: the same windows with the same `usedPct`, a `resetAt` within the tolerance, the same spend. */
function unchanged(point: UsagePoint, reading: AccountUsage): boolean {
  return point.spendUsd === reading.spendUsd && point.remainingUsd === reading.remainingUsd && point.windows.length === reading.windows.length
    && point.windows.every((w, i) => w.name === reading.windows[i]?.name && w.usedPct === reading.windows[i]?.usedPct && sameReset(w.resetAt, reading.windows[i]?.resetAt ?? null))
}

export function createUsageStore(records: Pick<RecordSets, 'getAllRecords' | 'putRecords' | 'deleteRecords'>): UsageStore {
  const load = async (): Promise<Map<string, Omit<StoredAccountUsage, 'key'>>> =>
    new Map(Object.entries(await records.getAllRecords(USAGE_READINGS_SET)).flatMap(([key, value]) => (isStored(value) ? [[key, value] as const] : [])))
  return {
    async record(accounts, at, now) {
      const held = await load()
      const changed: Record<string, Omit<StoredAccountUsage, 'key'>> = {}
      const cutoff = now.getTime() - USAGE_RETENTION_MS
      const atMs = at.getTime()
      const claimedSources = new Map<string, string>()
      for (const reading of accounts) {
        const base = held.get(reading.key) ?? { label: reading.label, kind: reading.kind, points: [] }
        const last = base.points[base.points.length - 1]
        const points = last !== undefined && unchanged(last, reading) ? [...base.points.slice(0, -1), { ...last, lastAt: Math.max(last.lastAt, atMs) }] : [...base.points, { at: atMs, lastAt: atMs, windows: reading.windows, ...(reading.spendUsd === undefined ? {} : { spendUsd: reading.spendUsd }), ...(reading.remainingUsd === undefined ? {} : { remainingUsd: reading.remainingUsd }) }]
        const next = { label: reading.label, kind: reading.kind, points, ...(reading.sources === undefined ? {} : { sources: reading.sources }) }
        held.set(reading.key, next)
        changed[reading.key] = next
        if (reading.kind === 'claude-subscription' && reading.sources !== undefined) {
          for (const source of reading.sources) claimedSources.set(`${source.machineId}\0${source.instanceId}`, reading.key)
        }
      }
      const gone: string[] = []
      if (claimedSources.size > 0) {
        for (const [key, account] of [...held]) {
          if (account.kind !== 'claude-subscription' || account.sources === undefined || account.sources.length === 0) continue
          const remaining = account.sources.filter((s) => {
            const owner = claimedSources.get(`${s.machineId}\0${s.instanceId}`)
            return owner === undefined || owner === key
          })
          if (remaining.length === account.sources.length) continue
          if (remaining.length === 0) {
            gone.push(key)
            held.delete(key)
            delete changed[key]
          } else {
            const updated = { ...account, sources: remaining }
            held.set(key, updated)
            changed[key] = updated
          }
        }
      }
      for (const [key, account] of held) {
        const kept = account.points.filter((p) => p.lastAt >= cutoff)
        if (kept.length === account.points.length) continue
        if (kept.length === 0) {
          gone.push(key)
          delete changed[key]
        } else changed[key] = { ...account, points: kept }
      }
      if (Object.keys(changed).length > 0) await records.putRecords(USAGE_READINGS_SET, changed)
      if (gone.length > 0) await records.deleteRecords(USAGE_READINGS_SET, gone)
    },
    async read() {
      return [...(await load())].map(([key, account]) => ({ key, ...account })).sort((a, b) => a.key.localeCompare(b.key))
    },
    async dropLegacy() {
      const held = await load()
      const legacy = [...held].flatMap(([key, account]) => (account.kind === 'claude-subscription' && account.sources === undefined ? [key] : []))
      if (legacy.length > 0) await records.deleteRecords(USAGE_READINGS_SET, legacy)
      return { dropped: legacy.length, remaining: held.size - legacy.length }
    },
  }
}
