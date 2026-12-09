// The `auto` launch machine: which connected machine a Start runs on when the press names none. Pure; the hub (`serve.ts`) builds the candidates from what the agents reported.
// docketship#2877: a machine admits a thread from its live load per core and its free memory. A thread count caps it only when the machine's `maxThreads` is set.
// docketship#3020: when the agent reports macOS memory pressure (`memoryPressure`), the machine admits only at `normal`, and the free-byte floor applies only without that reading.
// docketship#3005: when the agent reports measured CPU busy time (`cpuBusy`), the machine admits on that reading instead of load per core, which the macOS load average overstates.

import type { MemoryPressure } from '@docketship/contracts'
import { DEFAULT_ADMIT_CPU_BUSY, DEFAULT_ADMIT_LOAD_PER_CORE, DEFAULT_MIN_FREE_MEMORY_GB } from '../../../src/limits/admit-defaults.ts'

const GB = 1024 ** 3

/** A machine admits a new thread while its load per core (pending starts included) is under this, when Settings stores none for it (docketship#2890). */
export const ADMIT_LOAD_PER_CORE = DEFAULT_ADMIT_LOAD_PER_CORE
/** A machine whose agent reports `cpuBusy` admits a new thread while its busy share (pending starts included) is under this, when Settings stores none for it (docketship#3005). */
export const ADMIT_CPU_BUSY = DEFAULT_ADMIT_CPU_BUSY
/** A machine admits a new thread while it has at least this much free memory, when Settings stores none for it (docketship#2890). */
export const MIN_FREE_MEMORY_BYTES = DEFAULT_MIN_FREE_MEMORY_GB * GB
/** Load one launch adds to its machine's reading until the machine's own load average shows it: a thread running a test suite loads about two cores. */
export const PENDING_START_LOAD = 2

/** One connected machine that tracks the repo, as the pick reads it. */
export interface MachineCandidate {
  machine: string
  /** The 1-minute load the machine's agent last reported; null when it reported none (or a stale one): the machine cannot be compared and is skipped. */
  load: number | null
  /** docketship#3005: the share of CPU time not idle over the agent's last 60 s (0 to 1) the same report carried; null or absent when the agent sent none, and the machine is then admitted on load per core. */
  cpuBusy?: number | null
  /** docketship#3020: the macOS memory pressure the same report carried; null or absent when the agent sent none (an older agent, or a host without the sysctl), and the machine is then gated on `freeMemoryBytes`. */
  memoryPressure?: MemoryPressure | null
  /** The core count the same report carried (`cpuCount`). */
  cores: number | null
  /** The free memory the same report carried (`availableMemoryBytes`); null when the agent reported none, and the machine is then not memory-gated. */
  freeMemoryBytes: number | null
  /** Launches this hub sent to the machine in the last 3 minutes; each counts as `PENDING_START_LOAD` load. */
  pendingStarts: number
  /** Live threads on the machine plus launches sent to it that its agent has not listed yet. */
  threads: number
  /** The machine's hard thread cap: its stored `maxThreads`, else the config's; null when neither is set (no cap). */
  maxThreads: number | null
  /** The machine's hard load ceiling: its stored `maxLoad`, else twice its cores. */
  maxLoad: number | null
  /** docketship#2890: the machine's stored admit load per core; absent or null keeps `ADMIT_LOAD_PER_CORE`. */
  admitLoadPerCore?: number | null
  /** docketship#3005: the machine's stored admit CPU busy share; absent or null keeps `ADMIT_CPU_BUSY`. */
  admitCpuBusy?: number | null
  /** docketship#2890: the machine's stored free-memory floor in bytes; absent or null keeps `MIN_FREE_MEMORY_BYTES`. */
  minFreeMemoryBytes?: number | null
  /** Seconds since the machine's last resources sample arrived, stale or not; null or absent when none arrived since the hub started. Read only for the log. */
  sampleAgeS?: number | null
}

/** The machine a launch goes to and the numbers the pick read, for the log line. */
export interface MachinePick {
  machine: string
  loadPerCore: number
  /** The CPU busy share (pending starts included) the pick admitted on; null when the machine was admitted on load per core. */
  cpuBusy: number | null
  freeMemoryBytes: number | null
  threads: number
  maxThreads: number | null
}

/** What admitting a thread on one machine came to: the numbers read and, when it does not admit, the first reason. */
export interface Admission {
  admit: boolean
  /** The load per core with each pending start counted as `PENDING_START_LOAD`. */
  loadPerCore: number
  /** docketship#3005: the busy share with each pending start counted as `PENDING_START_LOAD` cores; null when the machine reported no `cpuBusy`. */
  cpuBusy: number | null
  freeMemoryBytes: number | null
  /** Why the machine does not admit; null when it does. */
  reason: string | null
}

const fixed = (value: number, digits: number): string => value.toFixed(digits)
const gb = (bytes: number): string => `${fixed(bytes / GB, 1)} GB`

/** Whether `c` admits a thread: on its CPU busy share when it reported one, else on its load per core; then on its memory pressure when it reported one, else on its free bytes. Null when it reported no load or no cores: such a machine cannot be judged and is skipped. */
export function admission(c: MachineCandidate): Admission | null {
  if (c.load === null || c.cores === null || !(c.cores > 0)) return null
  const pendingLoad = c.pendingStarts * PENDING_START_LOAD
  const loadPerCore = (c.load + pendingLoad) / c.cores
  const cpuBusy = c.cpuBusy === null || c.cpuBusy === undefined ? null : c.cpuBusy + pendingLoad / c.cores
  const base = { loadPerCore, cpuBusy, freeMemoryBytes: c.freeMemoryBytes }
  const memoryFloor = c.minFreeMemoryBytes ?? MIN_FREE_MEMORY_BYTES
  if (cpuBusy === null) {
    const admitLoad = c.admitLoadPerCore ?? ADMIT_LOAD_PER_CORE
    if (!(loadPerCore < admitLoad)) return { ...base, admit: false, reason: `load per core ${fixed(loadPerCore, 2)} is not under ${fixed(admitLoad, 2)}` }
  } else {
    const admitBusy = c.admitCpuBusy ?? ADMIT_CPU_BUSY
    if (!(cpuBusy < admitBusy)) return { ...base, admit: false, reason: `cpu busy ${fixed(cpuBusy, 2)} is not under ${fixed(admitBusy, 2)}` }
  }
  if (c.memoryPressure === null || c.memoryPressure === undefined) {
    if (c.freeMemoryBytes !== null && c.freeMemoryBytes < memoryFloor) return { ...base, admit: false, reason: `free memory ${gb(c.freeMemoryBytes)} is under ${gb(memoryFloor)}` }
  } else if (c.memoryPressure !== 'normal') {
    return { ...base, admit: false, reason: `memory pressure is ${c.memoryPressure}` }
  }
  if (c.maxThreads !== null && c.threads >= c.maxThreads) return { ...base, admit: false, reason: `threads ${c.threads} are at maxThreads ${c.maxThreads}` }
  if (c.maxLoad !== null && c.load > c.maxLoad) return { ...base, admit: false, reason: `load ${fixed(c.load, 1)} is above maxLoad ${fixed(c.maxLoad, 1)}` }
  return { ...base, admit: true, reason: null }
}

/** The candidate with the lowest CPU busy share (load per core for a machine that reported none) among those that admit a thread; a tie goes to `defaultMachine`, then to the first listed. Undefined when none admits. */
export function pickLaunchMachine(candidates: readonly MachineCandidate[], defaultMachine: string): MachinePick | undefined {
  let best: MachinePick | undefined
  for (const c of candidates) {
    const a = admission(c)
    if (a === null || !a.admit) continue
    const headroom = a.cpuBusy ?? a.loadPerCore
    const bestHeadroom = best === undefined ? 0 : best.cpuBusy ?? best.loadPerCore
    const better = best === undefined || headroom < bestHeadroom || (headroom === bestHeadroom && c.machine.toLowerCase() === defaultMachine.toLowerCase() && best.machine.toLowerCase() !== defaultMachine.toLowerCase())
    if (better) best = { machine: c.machine, loadPerCore: a.loadPerCore, cpuBusy: a.cpuBusy, freeMemoryBytes: a.freeMemoryBytes, threads: c.threads, maxThreads: c.maxThreads }
  }
  return best
}

/** The log line suffix of a pick: `load/core 0.50, free memory 8.0 GB, threads 0/4: admit` (`threads 0, no maxThreads` when the machine has no cap). */
export function pickDetail(pick: MachinePick): string {
  const memory = pick.freeMemoryBytes === null ? 'free memory not reported' : `free memory ${gb(pick.freeMemoryBytes)}`
  const threads = pick.maxThreads === null ? `threads ${pick.threads}, no maxThreads` : `threads ${pick.threads}/${pick.maxThreads}`
  const reading = pick.cpuBusy === null ? `load/core ${fixed(pick.loadPerCore, 2)}` : `cpu busy ${fixed(pick.cpuBusy, 2)}`
  return `${reading}, ${memory}, ${threads}: admit`
}

/**
 * Why no machine admits a thread, one clause per machine (`venus: free memory 2.0 GB is under 4.0 GB`), for the hold text and the log. Undefined when some machine admits, when no machine was given,
 * and when a machine reported no load: that machine cannot be judged, so the default machine's fallback stands.
 */
export function noRoomReason(candidates: readonly MachineCandidate[]): string | undefined {
  if (candidates.length === 0) return undefined
  const clauses: string[] = []
  for (const c of candidates) {
    const a = admission(c)
    if (a === null || a.admit) return undefined
    clauses.push(`${c.machine}: ${a.reason}`)
  }
  return clauses.join('; ')
}

/**
 * One clause per machine for the log line of a launch that falls back to the default machine: `venus: no reading, last sample 300 s ago`, `beta: load per core 1.67 is not under 1.00`,
 * or `mars: admits`. A machine with no reading is one whose last sample is missing or too old to count. No candidates: `no connected machine tracks the repo`.
 */
export function machineReadings(candidates: readonly MachineCandidate[]): string {
  if (candidates.length === 0) return 'no connected machine tracks the repo'
  return candidates
    .map((c) => {
      const a = admission(c)
      if (a === null) return `${c.machine}: no reading${c.sampleAgeS === null || c.sampleAgeS === undefined ? '' : `, last sample ${c.sampleAgeS} s ago`}`
      return `${c.machine}: ${a.admit ? 'admits' : a.reason}`
    })
    .join('; ')
}
