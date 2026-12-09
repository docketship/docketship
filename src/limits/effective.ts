import { DEFAULT_MAX_THREADS } from '../launch/start-queue.js'
import { DEFAULT_PARK_AFTER_MINUTES } from './admit-defaults.js'
import { loadHoldOf, type LoadReading } from './load-gate.js'
import type { ThreadLimits } from './store.js'
import type { UsagePace } from './usage-pace.js'

/** #840: the four numbers a bridge enforces; null is no limit. */
export interface EffectiveLimits {
  machineMaxThreads: number
  totalMaxThreads: number | null
  machineAutostartsPerHour: number | null
  totalAutostartsPerHour: number | null
  /** FRAME-12 (#1726): when autostart was paused (this machine's pause, else the `total` pause); null is not paused. */
  autostartPausedAt: string | null
  /** docketship#2951: the thread slots kept for the owner's own threads (the stored `total.reserveSlots`, else `DEFAULT_RESERVE_SLOTS`). `autostartThreadCap` subtracts them; a Start now press does not. */
  reserveSlots: number
  /** docketship#2500: the machine's load limit (its stored `maxLoad`, else twice its cores). Present only when a load reading was given. */
  maxLoad?: number
  /** docketship#2500: why starts wait ("Starts wait: load <n> is above <limit>"). Present only while the machine's load is above `maxLoad`; `localThreadCap` reads 0 then. */
  loadHold?: string
  /** docketship#4934: the saved hourly rates before the usage pace scaled them. Present only while `machineAutostartsPerHour` or `totalAutostartsPerHour` is below the saved rate. */
  savedMachineAutostartsPerHour?: number
  savedTotalAutostartsPerHour?: number
  /** docketship#4934: why the rates in force are below the saved ones ("Starts slowed: ..."). `autostartBudget` reads 0 while `usageHold` is set. */
  usagePace?: string
  /** docketship#4934: why automation launches nothing ("Starts wait: every Claude account is at or over the 70% weekly launch cap ..."). A press the owner makes (`localThreadCap`) still launches. */
  usageHold?: string
}

/** docketship#2951: slots kept free of automation when Settings stores no `total.reserveSlots`. */
export const DEFAULT_RESERVE_SLOTS = 2

/** #1073: this machine's hourly autostart rate when Settings saves none. Source: `picker.db` autostart launches per clock hour, median 6 and max 38 (2026-10-29). */
export const DEFAULT_MACHINE_AUTOSTARTS_PER_HOUR = 20

/**
 * #840: this machine's store, else `config.maxThreads`, else the default; each total is the stored total, else null.
 * #1073: an unsaved machine rate is `defaultAutostartsPerHour`, else `DEFAULT_MACHINE_AUTOSTARTS_PER_HOUR`; null there leaves it unlimited.
 */
export function effectiveLimits(input: { stored?: ThreadLimits | undefined; configMaxThreads?: number | undefined; defaultAutostartsPerHour?: number | null; load?: LoadReading | null | undefined; usage?: UsagePace | null | undefined }): EffectiveLimits {
  const gate = loadHoldOf(input.load, input.stored?.machine?.maxLoad)
  const savedMachine = input.stored?.machine?.autostartsPerHour ?? (input.defaultAutostartsPerHour === undefined ? DEFAULT_MACHINE_AUTOSTARTS_PER_HOUR : input.defaultAutostartsPerHour)
  const savedTotal = input.stored?.total?.autostartsPerHour ?? null
  // docketship#4934: the rate in force is floor(saved x factor).
  const factor = input.usage == null || input.usage.out ? 1 : input.usage.factor
  const scaled = (saved: number | null): number | null => (saved === null || factor >= 1 ? saved : Math.floor(saved * factor))
  const machineRate = scaled(savedMachine)
  const totalRate = scaled(savedTotal)
  return {
    machineMaxThreads: input.stored?.machine?.maxThreads ?? input.configMaxThreads ?? DEFAULT_MAX_THREADS,
    totalMaxThreads: input.stored?.total?.maxThreads ?? null,
    machineAutostartsPerHour: machineRate,
    totalAutostartsPerHour: totalRate,
    autostartPausedAt: input.stored?.machine?.autostartPausedAt ?? input.stored?.total?.autostartPausedAt ?? null,
    reserveSlots: input.stored?.total?.reserveSlots ?? DEFAULT_RESERVE_SLOTS,
    ...(gate === null ? {} : { maxLoad: gate.maxLoad }),
    ...(gate?.hold == null ? {} : { loadHold: gate.hold }),
    ...(machineRate !== savedMachine && savedMachine !== null ? { savedMachineAutostartsPerHour: savedMachine } : {}),
    ...(totalRate !== savedTotal && savedTotal !== null ? { savedTotalAutostartsPerHour: savedTotal } : {}),
    ...(factor < 1 && input.usage != null ? { usagePace: input.usage.reason } : {}),
    ...(input.usage?.out === true ? { usageHold: input.usage.reason } : {}),
  }
}

/** #840: how many threads this machine may run now: its own cap, or the total less what the peer runs, whichever is lower. docketship#2500: 0 while the machine's load is above its limit, so every start (autostart, retry, fix, a queued press) waits. */
export function localThreadCap(limits: EffectiveLimits, peerRunning: number): number {
  if (limits.loadHold !== undefined) return 0
  return Math.max(0, limits.totalMaxThreads === null ? limits.machineMaxThreads : Math.min(limits.machineMaxThreads, limits.totalMaxThreads - peerRunning))
}

/** docketship#2951: how many threads automation (autostart, retry, Fix, cleanup) may run now: `localThreadCap` less the reserve, never below 0. A press the owner makes (Start now) reads `localThreadCap`, so the reserve is his. */
export function autostartThreadCap(limits: EffectiveLimits, peerRunning: number): number {
  return Math.max(0, localThreadCap(limits, peerRunning) - limits.reserveSlots)
}

/** #840: true when an hourly autostart rate is in force, so a count that could not be read matters. */
export const hasAutostartRate = (limits: EffectiveLimits): boolean => limits.machineAutostartsPerHour !== null || limits.totalAutostartsPerHour !== null

/** #840: how many more autostarts the hourly rates allow, or null when neither rate is set. A pause (FRAME-12, #1726) leaves 0, and so does a load hold (docketship#2500) or a usage hold (docketship#4934: every Claude account at the launch cap), which holds the retry, Fix, cleanup and autostart picks that `localThreadCap` does not bound. A null count (it could not be read) with a rate set leaves 0: the machine rate needs this bridge's count, the total rate needs this bridge's and the peer's. */
export function autostartBudget(limits: EffectiveLimits, ownLastHour: number | null, peerLastHour: number | null): number | null {
  if (limits.autostartPausedAt !== null || limits.loadHold !== undefined || limits.usageHold !== undefined) return 0
  const machine = limits.machineAutostartsPerHour === null ? null : ownLastHour === null ? 0 : limits.machineAutostartsPerHour - ownLastHour
  const total = limits.totalAutostartsPerHour === null ? null : ownLastHour === null || peerLastHour === null ? 0 : limits.totalAutostartsPerHour - (ownLastHour + peerLastHour)
  if (machine === null && total === null) return null
  return Math.max(0, Math.min(machine ?? Infinity, total ?? Infinity))
}

/** docketship#3446: minutes a thread's pending question may wait before the hub parks the thread (the stored `total.parkAfterMinutes`, else 30). The owner chose 30 on 2026-11-13; 0 turns parking off. */
export const parkAfterMinutesOf = (stored: ThreadLimits | undefined): number => stored?.total?.parkAfterMinutes ?? DEFAULT_PARK_AFTER_MINUTES
