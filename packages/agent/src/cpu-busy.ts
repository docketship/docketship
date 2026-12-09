// docketship#3005: the share of CPU time not idle over the last 60 s, from `os.cpus()` tick counters. The macOS load average counts threads waiting on I/O and short-lived processes, so a Mac read
// 0.97 load per core while `top` showed it 82% idle. The hub admits a thread on this reading when the agent sends it.

/** Cumulative CPU ticks since boot: `idle` is the idle ticks of every core, `total` the ticks of every state of every core. */
export interface CpuTicks {
  idle: number
  total: number
}

/** The cores `os.cpus()` lists, with the fields this module reads. */
export interface CpuCore {
  times: { user: number; nice: number; sys: number; idle: number; irq: number }
}

/** How far back the busy share looks. */
const CPU_BUSY_WINDOW_MS = 60_000

/** The tick sums of `cpus`, the `os.cpus()` list. */
export function cpuTicksOf(cpus: readonly CpuCore[]): CpuTicks {
  let idle = 0
  let total = 0
  for (const { times } of cpus) {
    idle += times.idle
    total += times.user + times.nice + times.sys + times.idle + times.irq
  }
  return { idle, total }
}

/**
 * A sampler of the busy share over the last `windowMs`. It reads once at creation, so the first call has a baseline; each call reads again, drops readings older than the window (keeping the
 * newest one at or before the window's start as the baseline) and answers `1 - idle ticks / total ticks` between the baseline and now. Undefined when no tick passed between them.
 */
export function createCpuBusySampler(read: () => CpuTicks, now: () => number, windowMs: number = CPU_BUSY_WINDOW_MS): () => number | undefined {
  const readings: Array<CpuTicks & { at: number }> = [{ ...read(), at: now() }]
  return () => {
    const latest = { ...read(), at: now() }
    readings.push(latest)
    while (readings.length > 2 && readings[1]!.at <= latest.at - windowMs) readings.shift()
    const base = readings[0]!
    const total = latest.total - base.total
    if (!(total > 0)) return undefined
    const busy = 1 - (latest.idle - base.idle) / total
    return Math.min(1, Math.max(0, busy))
  }
}
