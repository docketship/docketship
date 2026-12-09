// docketship#2610 phase H3 (reqts/self-healing.md, `hub-resource`): the hub samples its own process every 30 s, at a random phase with jitter on each period (`createComparisonSchedule`, injected
// `random` and `schedule`). It samples one item, its own process, so principle 0 (reqts/design-principles.md) allows the timer; a pass walks no subjects and reads no store.
// CPU above 50% averaged over 5 minutes captures a 15 s CPU profile; heap above 85% of the cap captures a heap snapshot. Both go through the heal runner, so the hub process gets one capture per 24 h,
// and the record names the top functions or the heap figures plus the file. Heap above 95% asks for an exit after the pass; launchd's KeepAlive restarts the hub.
import type { HubHeal } from './heal.ts'
import { createComparisonSchedule } from './compare-schedule.ts'

/** The one subject of this invariant: the hub process. */
const RESOURCE_SUBJECT = 'hub:process'
const INVARIANT = 'hub-resource'

const DEFAULT_PERIOD_MS = 30_000
const DEFAULT_CPU_LIMIT_PCT = 50
const DEFAULT_CPU_WINDOW_MS = 5 * 60_000
const DEFAULT_PROFILE_MS = 15_000
const DEFAULT_HEAP_REPAIR_RATIO = 0.85
const DEFAULT_HEAP_EXIT_RATIO = 0.95

/** One reading of the hub process. `cpuMicros` is cumulative user plus system time; `at` is epoch milliseconds. */
export interface ResourceSample {
  at: number
  cpuMicros: number
  heapUsed: number
  heapLimit: number
}

/** A function and the milliseconds the profiler found the CPU in its own body. */
export interface TopFunction {
  name: string
  selfMs: number
}

/** What the sampler reads and writes about its own process. `hub-resource-live.ts` implements it with `process.cpuUsage`, `v8` and `node:inspector`; a test feeds fakes. */
export interface ResourceProbe {
  sample(): ResourceSample
  /** Profiles the process for `ms` and writes the profile to the state dir. `top` is the hottest functions by self time; `longest` is the longest unbroken busy run and its hottest functions. */
  profile(ms: number): Promise<{ file: string; top: readonly TopFunction[]; longest?: { ms: number; top: readonly TopFunction[] } }>
  heapSnapshot(): Promise<{ file: string }>
}

export interface HubResourceOptions {
  probe: ResourceProbe
  heal: Pick<HubHeal, 'run'>
  /** A number in [0, 1). Production passes `Math.random`. */
  random: () => number
  /** Runs `run` once after `delayMs` and returns the function that cancels it. Production wraps `setTimeout`. */
  schedule: (run: () => void, delayMs: number) => () => void
  /** Asks the process to exit after the current pass, with the reason it logged. The hub stops cleanly and launchd restarts it. */
  exit: (reason: string) => void
  log: (message: string) => void
  /** Base period between samples. Default 30 s. */
  periodMs?: number
  /** CPU percent (of one core, averaged over `cpuWindowMs`) above which the hub captures a profile. Default 50. */
  cpuLimitPct?: number
  /** Default 5 minutes. */
  cpuWindowMs?: number
  /** Length of the CPU profile. Default 15 s. */
  profileMs?: number
  /** Heap used over the heap limit above which the hub captures a snapshot. Default 0.85. */
  heapRepairRatio?: number
  /** Heap used over the heap limit above which the hub exits after the pass. Default 0.95. */
  heapExitRatio?: number
}

export interface HubResource {
  /** Arms the first pass at a random offset inside one period. */
  start(): void
  stop(): void
  /** One pass now. A pass after an exit request does nothing. */
  sampleOnce(): Promise<void>
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const pct = (ratio: number): string => `${Math.round(ratio * 100)}%`
const mb = (bytes: number): string => `${Math.round(bytes / 1_048_576)} MB`

export function createHubResource(options: HubResourceOptions): HubResource {
  const { probe, heal, log } = options
  const cpuLimitPct = options.cpuLimitPct ?? DEFAULT_CPU_LIMIT_PCT
  const cpuWindowMs = options.cpuWindowMs ?? DEFAULT_CPU_WINDOW_MS
  const profileMs = options.profileMs ?? DEFAULT_PROFILE_MS
  const heapRepairRatio = options.heapRepairRatio ?? DEFAULT_HEAP_REPAIR_RATIO
  const heapExitRatio = options.heapExitRatio ?? DEFAULT_HEAP_EXIT_RATIO
  const timing = createComparisonSchedule({ random: options.random, schedule: options.schedule, periodMs: options.periodMs ?? DEFAULT_PERIOD_MS, spacingMs: 0 })
  /** The samples of the last window, oldest first. The first one is the newest sample at or before the window's start, the baseline the CPU average is taken from. */
  let recent: ResourceSample[] = []
  let exiting = false

  /** CPU percent of one core averaged over the window; undefined until the samples span the whole window. */
  const cpuPercent = (): number | undefined => {
    const first = recent[0]
    const last = recent[recent.length - 1]
    if (first === undefined || last === undefined || last.at - first.at < cpuWindowMs) return undefined
    return ((last.cpuMicros - first.cpuMicros) / 1000 / (last.at - first.at)) * 100
  }

  const record = (sample: ResourceSample): void => {
    recent.push(sample)
    while (recent.length > 1 && (recent[1]?.at ?? Infinity) <= sample.at - cpuWindowMs) recent = recent.slice(1)
  }

  const capture = async (cause: 'cpu' | 'heap', cpu: number | undefined, sample: ResourceSample): Promise<void> => {
    const ratio = sample.heapUsed / sample.heapLimit
    await heal.run({ subject: RESOURCE_SUBJECT, invariant: INVARIANT, cause }, async () => {
      try {
        if (cause === 'heap') {
          const { file } = await probe.heapSnapshot()
          return { key: `heap ${pct(ratio)} (${mb(sample.heapUsed)} of ${mb(sample.heapLimit)}); snapshot ${file}`, value: `Delete ${file}; no hub state changed` }
        }
        const { file, top } = await probe.profile(profileMs)
        const named = top.slice(0, 10).map((f) => `${f.name} ${Math.round(f.selfMs)} ms`)
        return { key: `cpu ${Math.round(cpu ?? 0)}% over ${Math.round(cpuWindowMs / 60_000)} min; top by self time: ${named.join(', ') || 'none'}`, value: `Delete ${file}; no hub state changed` }
      } catch (error) {
        log(`hub heal: hub-resource ${cause} capture failed: ${errorText(error)}`)
        throw error
      }
    })
  }

  const sampleOnce = async (): Promise<void> => {
    if (exiting) return
    const sample = probe.sample()
    record(sample)
    const ratio = sample.heapUsed / sample.heapLimit
    const cpu = cpuPercent()
    const cause = ratio > heapRepairRatio ? 'heap' : cpu !== undefined && cpu > cpuLimitPct ? 'cpu' : undefined
    if (cause !== undefined) {
      try {
        await capture(cause, cpu, sample)
      } catch (error) {
        log(`hub heal: hub-resource ${cause} repair failed: ${errorText(error)}`)
      }
    }
    // The capture ran first, then the exit: a capped repair (one capture in 24 h) still exits, because a hub at 95% of its heap is about to die.
    if (ratio > heapExitRatio) {
      exiting = true
      const reason = `heap at ${pct(ratio)} of its ${mb(sample.heapLimit)} limit (${mb(sample.heapUsed)} used), above ${pct(heapExitRatio)}: exiting after this pass so launchd restarts the hub`
      log(`hub heal: hub-resource ${reason}`)
      timing.stop()
      options.exit(reason)
    }
  }

  return {
    start: () => timing.start(sampleOnce),
    stop: () => timing.stop(),
    sampleOnce,
  }
}
