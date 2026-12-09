// A CPU profile after the hub's event loop freezes. `hub-resource` profiles only on sustained CPU, and none of its 15 s profiles held a freeze over 1.2 s, while the hub logged freezes of up to 36 s.
// Freezes come in runs (57 minutes over 5 s and 443 over 3 s from 2026-11-29 09:41 to 2026-11-30 20:00), so a profile that starts after one catches the next. The profile file goes to the heal folder
// through the same probe, which keeps at most 5 files.
import type { TopFunction } from './hub-resource.ts'

const DEFAULT_PROFILE_MS = 600_000
const DEFAULT_COOLDOWN_MS = 2 * 3_600_000
const TOP_LOGGED = 3

export interface FreezeProfilerOptions {
  /** Profiles the hub for `ms`; `longest` is the profile's longest unbroken busy run. `createProcessProbe(...).profile` in production. */
  profile: (ms: number) => Promise<{ file: string; longest?: { ms: number; top: readonly TopFunction[] } }>
  log: (line: string) => void
  /** Epoch milliseconds. */
  now: () => number
  /** Default 10 minutes. */
  profileMs?: number
  /** The least time from one profile's start to the next. Default 2 h. */
  cooldownMs?: number
}

export interface FreezeProfiler {
  /** A minute whose longest event loop delay was `maxMs`. Starts a profile unless one runs or the last started within the cooldown. */
  onFreeze(maxMs: number): void
}

export function createFreezeProfiler(options: FreezeProfilerOptions): FreezeProfiler {
  const profileMs = options.profileMs ?? DEFAULT_PROFILE_MS
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS
  let running = false
  let lastStart: number | undefined
  return {
    onFreeze(maxMs) {
      const now = options.now()
      if (running || (lastStart !== undefined && now - lastStart < cooldownMs)) return
      running = true
      lastStart = now
      options.log(`hub: freeze of ${Math.round(maxMs)} ms; profiling the next ${Math.round(profileMs / 60_000)} min`)
      const report = (line: string): void => {
        running = false
        options.log(line)
      }
      void options.profile(profileMs).then(
        ({ file, longest }) => {
          const top = (longest?.top ?? []).slice(0, TOP_LOGGED).map((f) => `${f.name} ${Math.round(f.selfMs)} ms`)
          report(`hub: freeze profile ${file}: longest busy run ${Math.round(longest?.ms ?? 0)} ms${top.length === 0 ? '' : `; ${top.join(', ')}`}`)
        },
        (error: unknown) => report(`hub: freeze profile failed: ${error instanceof Error ? error.message : String(error)}`),
      )
    },
  }
}
