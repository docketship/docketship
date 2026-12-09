import { FENCE_EPOCH_KEY, LOG_ONLY_NEW, type FencedClaim, type StateStore } from './state-store.js'

/** A `StateStore` held in this process's memory: the reference the shared contract test runs first, and the stand-in for tests that need a store without a database. Traffic counts JSON lengths. */
export function createMemoryStateStore(now: () => number = Date.now): StateStore {
  const entries = new Map<string, { json: string; expiresAt: number | null }>()
  const live = (key: string) => {
    const entry = entries.get(key)
    if (entry !== undefined && entry.expiresAt !== null && entry.expiresAt <= now()) {
      entries.delete(key)
      return undefined
    }
    return entry
  }
  const sets = new Map<string, Map<string, string>>()
  const logs = new Map<string, Array<{ seq: number; json: string }>>()
  const waiters = new Set<() => void>()
  const traffic = { sentBytes: 0, receivedBytes: 0 }
  const sent = (json: string) => {
    traffic.sentBytes += json.length
    return json
  }
  const received = (json: string): unknown => {
    traffic.receivedBytes += json.length
    return JSON.parse(json)
  }
  const after = (log: string, seq: number, count: number | undefined) => {
    const found = (logs.get(log) ?? []).filter((e) => e.seq > seq)
    return (count === undefined ? found : found.slice(0, count)).map((e) => ({ cursor: `${e.seq}-0`, entry: received(e.json) }))
  }
  const lastSeq = (log: string) => logs.get(log)?.at(-1)?.seq ?? 0
  const isHolder = (key: string, holder: string) => {
    const entry = live(key)
    return entry !== undefined && entry.json === JSON.stringify(holder) ? entry : undefined
  }
  /** The live claim on `key` when it carries `epoch`. */
  const fencedAt = (key: string, epoch: number) => {
    const entry = live(key)
    if (entry === undefined) return undefined
    const claim = JSON.parse(entry.json) as Partial<FencedClaim> | null
    return claim !== null && typeof claim === 'object' && claim.epoch === epoch ? { entry, claim: claim as FencedClaim } : undefined
  }
  const setIfAbsent = async (key: string, value: unknown, ttlMs?: number) => {
    if (live(key) !== undefined) return false
    entries.set(key, { json: sent(JSON.stringify(value)), expiresAt: ttlMs === undefined ? null : now() + ttlMs })
    return true
  }
  return {
    get: async (key) => {
      const entry = live(key)
      return entry === undefined ? undefined : received(entry.json)
    },
    set: async (key, value) => {
      entries.set(key, { json: sent(JSON.stringify(value)), expiresAt: null })
    },
    delete: async (key) => live(key) !== undefined && entries.delete(key),
    setIfAbsent,
    claimLease: (key, holder, ttlMs) => setIfAbsent(key, holder, ttlMs),
    renewLease: async (key, holder, ttlMs) => {
      const entry = isHolder(key, holder)
      if (entry === undefined) return false
      traffic.sentBytes += holder.length
      entry.expiresAt = now() + ttlMs
      return true
    },
    releaseLease: async (key, holder) => {
      if (isHolder(key, holder) === undefined) return false
      traffic.sentBytes += holder.length
      return entries.delete(key)
    },
    claimFenced: async (key, holder, ttlMs) => {
      if (live(key) !== undefined) return null
      const counter = live(FENCE_EPOCH_KEY)
      const epoch = (counter === undefined ? 0 : Number(JSON.parse(counter.json))) + 1
      entries.set(FENCE_EPOCH_KEY, { json: JSON.stringify(epoch), expiresAt: null })
      const claim: FencedClaim = { holder, epoch, at: now() }
      entries.set(key, { json: sent(JSON.stringify(claim)), expiresAt: now() + ttlMs })
      return epoch
    },
    writeFenced: async (key, epoch, state, ttlMs) => {
      const found = fencedAt(key, epoch)
      if (found === undefined) return false
      const claim: FencedClaim = { holder: found.claim.holder, epoch, ...(found.claim.at === undefined ? {} : { at: found.claim.at }), state }
      entries.set(key, { json: sent(JSON.stringify(claim)), expiresAt: now() + ttlMs })
      return true
    },
    releaseFenced: async (key, epoch) => {
      if (fencedAt(key, epoch) === undefined) return false
      traffic.sentBytes += String(epoch).length
      return entries.delete(key)
    },
    putRecords: async (set, records) => {
      const ids = Object.keys(records)
      if (ids.length === 0) return
      const stored = sets.get(set) ?? new Map<string, string>()
      for (const id of ids) stored.set(id, sent(JSON.stringify(records[id])))
      sets.set(set, stored)
    },
    deleteRecords: async (set, ids) => {
      const records = sets.get(set)
      if (records === undefined) return 0
      const removed = ids.filter((id) => records.delete(id)).length
      if (records.size === 0) sets.delete(set)
      return removed
    },
    getRecords: async (set, ids) => {
      const records = sets.get(set)
      const out: Record<string, unknown> = {}
      for (const id of ids) {
        const json = records?.get(id)
        if (json !== undefined) out[id] = received(json)
      }
      return out
    },
    getAllRecords: async (set) => Object.fromEntries([...(sets.get(set) ?? [])].map(([id, json]) => [id, received(json)])),
    append: async (log, entry, maxLen) => {
      const list = logs.get(log) ?? []
      const seq = (list.at(-1)?.seq ?? 0) + 1
      list.push({ seq, json: sent(JSON.stringify(entry)) })
      if (maxLen !== undefined && list.length > maxLen) list.splice(0, list.length - maxLen)
      logs.set(log, list)
      for (const wake of [...waiters]) wake()
      return `${seq}-0`
    },
    readAfter: async (log, cursor, opts = {}) => {
      const seq = cursor === LOG_ONLY_NEW ? lastSeq(log) : Number.parseInt(cursor, 10)
      const ready = after(log, seq, opts.count)
      if (ready.length > 0 || opts.waitMs === undefined) return ready
      return new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer)
          waiters.delete(check)
          resolve(after(log, seq, opts.count))
        }
        const check = () => {
          if ((logs.get(log) ?? []).some((e) => e.seq > seq)) finish()
        }
        const timer = setTimeout(finish, opts.waitMs)
        waiters.add(check)
      })
    },
    lastCursor: async (log) => {
      const seq = logs.get(log)?.at(-1)?.seq
      return seq === undefined ? null : `${seq}-0`
    },
    firstCursor: async (log) => {
      const seq = logs.get(log)?.at(0)?.seq
      return seq === undefined ? null : `${seq}-0`
    },
    inventory: async () => ({
      keys: [...entries.keys()].flatMap((key) => {
        const entry = live(key)
        return entry === undefined ? [] : [{ key, ttlMs: entry.expiresAt === null ? null : entry.expiresAt - now() }]
      }),
      sets: [...sets].filter(([, records]) => records.size > 0).map(([name]) => name),
      logs: [...logs].filter(([, list]) => list.length > 0).map(([name]) => name),
    }),
    close: async () => {
      entries.clear()
      sets.clear()
      logs.clear()
      for (const wake of [...waiters]) wake()
    },
    traffic: () => ({ ...traffic }),
  }
}
