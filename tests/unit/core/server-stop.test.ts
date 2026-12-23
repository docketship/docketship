// docketship#350: when a thread's preview server is due to stop. A pinned thread has its own limit, and none by default.
import { describe, expect, it } from 'vitest'
import { quietSinceOf } from '../../../src/cli/commands/server-stop-cli.ts'
import { DEFAULT_SERVER_STOP, readServerStopSetting, serverStopDueAt, serverStopProblems } from '../../../src/core/server-stop.ts'

const MIN = 60_000
const HOUR = 60 * MIN
const T0 = Date.parse('2026-12-23T12:00:00.000Z')
const run = (status: string, at: number) => ({ status, requestedAt: new Date(at).toISOString() })

describe('serverStopDueAt', () => {
  it('is 15 quiet minutes for an ordinary thread and never for a pinned one, by default', () => {
    expect(serverStopDueAt({ quietSince: T0, pinned: false }, DEFAULT_SERVER_STOP)).toBe(T0 + 15 * MIN)
    expect(serverStopDueAt({ quietSince: T0, pinned: true }, DEFAULT_SERVER_STOP)).toBeNull()
  })

  it('uses the pinned limit in hours when the owner set one, and the ordinary limit again after an unpin', () => {
    const setting = { minutes: 20, pinnedHours: 48 }
    expect(serverStopDueAt({ quietSince: T0, pinned: true }, setting)).toBe(T0 + 48 * HOUR)
    expect(serverStopDueAt({ quietSince: T0, pinned: false }, setting)).toBe(T0 + 20 * MIN)
  })
})

describe('quietSinceOf', () => {
  it('counts from the newest run when it is later than the last quiet start', () => {
    expect(quietSinceOf([run('completed', T0 + 5 * MIN), run('completed', T0)], T0, T0 + 9 * MIN)).toBe(T0 + 5 * MIN)
    expect(quietSinceOf([run('completed', T0 - HOUR)], T0, T0 + 9 * MIN)).toBe(T0)
    expect(quietSinceOf([], T0, T0 + 9 * MIN)).toBe(T0)
  })

  it('starts over at now while a run is still going', () => {
    expect(quietSinceOf([run('running', T0)], T0, T0 + 40 * MIN)).toBe(T0 + 40 * MIN)
  })
})

describe('readServerStopSetting', () => {
  it('reads a stored setting, and an absent, malformed or out-of-range value as its default', () => {
    expect(readServerStopSetting(JSON.stringify({ minutes: 30, pinnedHours: 24 }))).toEqual({ minutes: 30, pinnedHours: 24 })
    expect(readServerStopSetting(undefined)).toEqual({ minutes: 15, pinnedHours: null })
    expect(readServerStopSetting('nope')).toEqual({ minutes: 15, pinnedHours: null })
    expect(readServerStopSetting('null')).toEqual({ minutes: 15, pinnedHours: null })
    expect(readServerStopSetting(JSON.stringify({ minutes: 0, pinnedHours: -1 }))).toEqual({ minutes: 15, pinnedHours: null })
  })

  it('names the field that is out of range', () => {
    expect(serverStopProblems({ minutes: 15, pinnedHours: null })).toEqual({ minutes: null, pinnedHours: null })
    expect(serverStopProblems({ minutes: 0, pinnedHours: 721 })).toEqual({ minutes: 'Enter whole minutes, 1 to 1440.', pinnedHours: 'Enter whole hours, 1 to 720, or leave it empty for never.' })
  })
})
