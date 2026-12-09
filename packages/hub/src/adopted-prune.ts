// docketship#2229: the shared `adopted` set binds a thread to a subject. A bind lives as long as its thread; two paths remove a record: `threads/{id}:delete` (ThreadsService) and this one.
// A record whose thread no agent has reported for `ADOPTED_UNREPORTED_MS` is deleted on the hub's ledger refresh. The first refresh that finds the thread unreported stamps the time in the hub's
// own `adopted-missing` set (a `hub:` key, so the clock survives a hub restart); a refresh that finds the thread reported clears the stamp.
import type { StateStore } from '../../../src/state/state-store.ts'

const ADOPTED_UNREPORTED_MS = 14 * 24 * 60 * 60 * 1000
const MISSING_SET = 'adopted-missing'

export interface AdoptedPrunerDeps {
  /** The hub's own store (every key under `hub:`), where the first-missing times live. */
  store: StateStore
  /** The thread ids any agent has reported, stale ones included. */
  held: () => Promise<ReadonlySet<string>>
  /** Deletes a thread's shared `adopted` record and names it in the change log. */
  remove: (threadId: string) => Promise<unknown>
  now: () => number
  ttlMs?: number
}

export interface AdoptedPruner {
  /** One pass over the thread ids the shared `adopted` set holds. */
  prune(adopted: readonly string[]): Promise<void>
}

export function createAdoptedPruner(deps: AdoptedPrunerDeps): AdoptedPruner {
  const ttl = deps.ttlMs ?? ADOPTED_UNREPORTED_MS
  /** Thread id to the ISO time a pass first found it unreported; loaded once from the store, then kept in step with it. */
  let missing: Map<string, string> | undefined
  return {
    async prune(adopted) {
      missing ??= new Map(Object.entries(await deps.store.getAllRecords(MISSING_SET)).flatMap(([id, at]) => (typeof at === 'string' ? [[id, at] as const] : [])))
      if (adopted.length === 0 && missing.size === 0) return
      const held = await deps.held()
      const at = deps.now()
      const stamp: Record<string, string> = {}
      const clear: string[] = []
      for (const id of adopted) {
        const since = missing.get(id)
        if (held.has(id)) {
          if (since !== undefined) clear.push(id)
        } else if (since === undefined) {
          stamp[id] = new Date(at).toISOString()
        } else if (at - Date.parse(since) >= ttl) {
          await deps.remove(id)
          clear.push(id)
        }
      }
      // A stamp for a record the set no longer holds (a delete, or a bridge's own cleanup) goes too.
      for (const id of missing.keys()) if (!adopted.includes(id) && !clear.includes(id)) clear.push(id)
      if (Object.keys(stamp).length > 0) await deps.store.putRecords(MISSING_SET, stamp)
      if (clear.length > 0) await deps.store.deleteRecords(MISSING_SET, clear)
      for (const [id, time] of Object.entries(stamp)) missing.set(id, time)
      for (const id of clear) missing.delete(id)
    },
  }
}
