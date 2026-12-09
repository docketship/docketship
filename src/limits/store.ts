import { z } from 'zod'
import { errorMessage } from '../util/errors.js'

/** #840: a peer bridge's address must be an http(s) URL. */
const HttpUrlSchema = z.string().refine((value) => {
  try {
    const { protocol } = new URL(value)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}, 'must be an http(s) URL')

const LimitBlockSchema = z.object({
  maxThreads: z.number().int().positive().optional(),
  autostartsPerHour: z.number().int().min(0).optional(),
  /** FRAME-12 (#1726): ISO time autostart was paused at; absent is not paused. `machine` stops this bridge, `total` stops both (the peer reads it from its usage). */
  autostartPausedAt: z.string().min(1).optional(),
})

/** docketship#2951: the `total` block adds the reserve, the thread slots (across machines) that automation never fills, kept for the owner's own threads. Unset: `DEFAULT_RESERVE_SLOTS`. */
const TotalBlockSchema = LimitBlockSchema.extend({
  reserveSlots: z.number().int().min(0).optional(),
  /** docketship#3446: minutes a thread's pending question may wait before the hub parks the thread (interrupts its run and keeps the question on the card). Unset: `DEFAULT_PARK_AFTER_MINUTES`; 0 turns parking off. */
  parkAfterMinutes: z.number().int().min(0).optional(),
})

/** docketship#2500: the `machine` block adds a load limit; a bridge or hub holds starts while the machine's 1-minute load average is above it. Unset: twice the machine's core count. */
const MachineBlockSchema = LimitBlockSchema.extend({
  maxLoad: z.number().positive().optional(),
  /** docketship#2890: the hub admits a thread on this machine while its load per core is under this. Unset: `DEFAULT_ADMIT_LOAD_PER_CORE`. */
  admitLoadPerCore: z.number().positive().optional(),
  /** docketship#3005: the hub admits a thread on this machine while its measured CPU busy share (0 to 1) is under this, when its agent reports one. Unset: `DEFAULT_ADMIT_CPU_BUSY`. */
  admitCpuBusy: z.number().positive().max(1).optional(),
  /** docketship#2890: the hub admits a thread on this machine while it has at least this many GB free. Unset: `DEFAULT_MIN_FREE_MEMORY_GB`; 0 turns the memory gate off. */
  minFreeMemoryGb: z.number().min(0).optional(),
})

/** #840: the shape of `thread-limits.json` and of `limits` in `GET /api/limits/usage`. An unset field is no limit (`maxThreads` of `machine`: config, then the default; `autostartsPerHour` of `machine`: the default, #1073). */
export const ThreadLimitsSchema = z.object({
  machine: MachineBlockSchema.optional(),
  total: TotalBlockSchema.optional(),
  peerUrl: HttpUrlSchema.optional(),
})
export type ThreadLimits = z.infer<typeof ThreadLimitsSchema>

/** reqts/shared-state-consolidation.md section 1: with a shared store, `total` and `peerUrl` live in this pref, shared by every bridge. */
export const THREAD_LIMITS_KEY = 'settings:thread-limits'
/** The pref holding the `machine` block of the bridge on `host`: each machine keeps its own. */
export const machineLimitsKey = (host: string): string => `${THREAD_LIMITS_KEY}:${host.toLowerCase()}`

const SharedPartSchema = ThreadLimitsSchema.pick({ total: true, peerUrl: true })

/** The pref keys a shared-store limits read needs: the shared part and every machine's block. The hub (docketship#2259) reads them from the shared `prefs` set. */
export const isThreadLimitsKey = (key: string): boolean => key === THREAD_LIMITS_KEY || key.startsWith(`${THREAD_LIMITS_KEY}:`)

/** The limits `host` enforces, from the shared prefs (`settings:thread-limits` for `total` and `peerUrl`, `settings:thread-limits:<host>` for `machine`); `problems` names each value that could not be used. The bridge's `inspect` and the hub's launch runner both read through it. */
export function limitsFromPrefs(held: Readonly<Record<string, string>>, host: string): { limits: ThreadLimits | undefined; problems: string[] } {
  const problems: string[] = []
  const parse = <T>(key: string, schema: z.ZodType<T>): T | undefined => {
    const raw = held[key]
    if (raw === undefined) return undefined
    let value: unknown
    try {
      value = JSON.parse(raw)
    } catch (error) {
      problems.push(`${key}: ${errorMessage(error)}`)
      return undefined
    }
    const parsed = schema.safeParse(value)
    if (parsed.success) return parsed.data
    problems.push(`${key}: ${parsed.error.message.slice(0, 200)}`)
    return undefined
  }
  const shared = parse(THREAD_LIMITS_KEY, SharedPartSchema)
  const machine = parse(machineLimitsKey(host), MachineBlockSchema)
  const limits: ThreadLimits | undefined = shared === undefined && machine === undefined ? undefined : { ...shared, ...(machine === undefined ? {} : { machine }) }
  return { limits, problems }
}
