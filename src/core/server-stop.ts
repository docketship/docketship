// docketship#350: when the preview servers a thread started are stopped. No imports: the Settings page bundles this file for the browser, and the hub and `docketship server-stop` read the same rules.
/** The shared-prefs key the Settings card writes the limits under (a `settings:` key, so only the `server-stop` service writes it). */
export const SERVER_STOP_KEY = 'settings:server-stop'

export interface ServerStopSetting {
  /** Quiet minutes before an ordinary thread's servers stop. */
  minutes: number
  /** Quiet hours before a pinned thread's servers stop; null: never. */
  pinnedHours: number | null
}

export const DEFAULT_SERVER_STOP: ServerStopSetting = { minutes: 15, pinnedHours: null }
export const SERVER_STOP_MAX = { minutes: 1440, pinnedHours: 720 } as const

const inRange = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max

/** The problem with each limit, or null for a valid one. */
export function serverStopProblems(setting: ServerStopSetting): { minutes: string | null; pinnedHours: string | null } {
  return {
    minutes: inRange(setting.minutes, SERVER_STOP_MAX.minutes) ? null : `Enter whole minutes, 1 to ${SERVER_STOP_MAX.minutes}.`,
    pinnedHours: setting.pinnedHours === null || inRange(setting.pinnedHours, SERVER_STOP_MAX.pinnedHours) ? null : `Enter whole hours, 1 to ${SERVER_STOP_MAX.pinnedHours}, or leave it empty for never.`,
  }
}

/** The stored setting; an absent, malformed or out-of-range limit reads as its default. */
export function readServerStopSetting(text: string | undefined): ServerStopSetting {
  if (text === undefined) return DEFAULT_SERVER_STOP
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return DEFAULT_SERVER_STOP
    const { minutes, pinnedHours } = parsed as { minutes?: unknown; pinnedHours?: unknown }
    return {
      minutes: inRange(minutes, SERVER_STOP_MAX.minutes) ? minutes : DEFAULT_SERVER_STOP.minutes,
      pinnedHours: inRange(pinnedHours, SERVER_STOP_MAX.pinnedHours) ? pinnedHours : DEFAULT_SERVER_STOP.pinnedHours,
    }
  } catch {
    return DEFAULT_SERVER_STOP
  }
}

/** The instant the servers are due to stop, or null for never. */
export function serverStopDueAt(thread: { quietSince: number; pinned: boolean }, setting: ServerStopSetting): number | null {
  if (!thread.pinned) return thread.quietSince + setting.minutes * 60_000
  return setting.pinnedHours === null ? null : thread.quietSince + setting.pinnedHours * 3_600_000
}
