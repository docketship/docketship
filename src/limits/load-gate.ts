// docketship#2500: starts wait while the machine's 1-minute load average is above its load limit. Pure: the bridge reads the load from its own host and the hub from the machine's agent report, and both call `loadHoldOf`.

/** A machine's 1-minute load average and its core count, read together. */
export interface LoadReading {
  /** The 1-minute load average. */
  one: number
  cores: number
}

/** The load limit is this many times the core count when the machine's limits store none (docketship#2500: six threads running test suites pushed a 12-core Studio to load 188 on 2026-11-08). */
const LOAD_LIMIT_PER_CORE = 2

/** The limit a machine with `cores` cores uses when its store sets none. */
export const defaultMaxLoad = (cores: number): number => LOAD_LIMIT_PER_CORE * cores

const rounded = (value: number): string => String(Math.round(value * 10) / 10)

/** The text the Limits card and the wall frame show while starts wait. */
export const loadHoldReason = (one: number, limit: number): string => `Starts wait: load ${rounded(one)} is above ${rounded(limit)}`

/**
 * The load limit in force for `reading` and, while the load is strictly above it, the reason starts wait (`hold`; null otherwise).
 * Null when the machine has no reading (no agent report yet, or a count that is not a positive number): such a machine is not held, since a start cannot be judged without a load.
 */
export function loadHoldOf(reading: LoadReading | null | undefined, storedMaxLoad: number | undefined): { maxLoad: number; hold: string | null } | null {
  if (reading === null || reading === undefined || !Number.isFinite(reading.one) || !(reading.cores > 0)) return null
  const maxLoad = storedMaxLoad ?? defaultMaxLoad(reading.cores)
  return { maxLoad, hold: reading.one > maxLoad ? loadHoldReason(reading.one, maxLoad) : null }
}
