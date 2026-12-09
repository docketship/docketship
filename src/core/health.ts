// #1077: one registry of what each outside system last told the bridge. Adapters write it from the calls they already make (no probe of
// its own); the page banner and the automation tick read it. `since` is in memory only: a restart resets every dependency to up.

type DependencyId = 't3' | 'github' | 'store' | 'peer' | `env:${string}`
type HealthStatus = 'up' | 'degraded' | 'down'

interface HealthEntry {
  id: DependencyId
  status: HealthStatus
  /** When the dependency entered its current status. */
  since: string
  /** What the adapter said when it wrote the status; null while up. */
  reason: string | null
}

export interface Health {
  /** Writes `id`'s status. `since` moves only when the status changes; the reason always updates. */
  set(id: DependencyId, status: HealthStatus, reason?: string): void
  /** `up` for a dependency no adapter has written. */
  status(id: DependencyId): HealthStatus
  /** Every written dependency, in the order first written. */
  entries(): HealthEntry[]
  down(): HealthEntry[]
  /** `listener` runs when a dependency's status changes. Returns the stop function. */
  onChange(listener: () => void): () => void
}

export function createHealth(now: () => Date): Health {
  const entries = new Map<DependencyId, HealthEntry>()
  const listeners = new Set<() => void>()
  return {
    set(id, status, reason) {
      const prev = entries.get(id)
      const changed = (prev?.status ?? 'up') !== status
      entries.set(id, { id, status, since: prev !== undefined && !changed ? prev.since : now().toISOString(), reason: status === 'up' ? null : (reason ?? null) })
      if (changed) for (const listener of listeners) listener()
    },
    status: (id) => entries.get(id)?.status ?? 'up',
    entries: () => [...entries.values()],
    down: () => [...entries.values()].filter((e) => e.status === 'down'),
    onChange(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
}
