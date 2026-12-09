// The owner, 2026-12-03: the Capacity panel shows each pool's usage now, its forecast at reset, its cap and the even-pace
// point. The forecast extends the 7-day used percent by the hub's 7-day burn (`projection.inputs.slope7dPctPerH`) over the
// hours left to the 7-day reset.
import { describe, expect, it } from 'vitest'
import { capacityView } from '../../src/page/v2/model.js'
import type { RunwayResponse } from '../../src/usage/runway-response.js'

const NOW = Date.parse('2026-12-03T12:00:00Z')
const HOUR = 3_600_000
const at = (h: number): string => new Date(NOW + h * HOUR).toISOString()

type Account = RunwayResponse['accounts'][number]
const projection = (slope: number | null, used7dPct: number): NonNullable<Account['projection']> => ({
  used7dPct,
  launches: { kind: 'unknown' },
  interactive: { kind: 'unknown' },
  throttle: { kind: 'unknown' },
  inputs: { slope7dPctPerH: slope, readings7d: 12, slope5hPctPerH: null, readings5h: 0, windowMinutes: 120 },
})
const pool = (key: string, label: string, usedPct: number, resetInH: number, slope: number | null): Account => ({
  key, label, kind: 'claude-subscription', sources: [], usdLeft: null,
  windows: [{ name: '7d', usedPct, resetAt: at(resetInH) }],
  projection: projection(slope, usedPct),
})
const runway = (accounts: Account[]): RunwayResponse => ({
  accounts,
  signInProblems: [],
  providers: [],
  machineProblems: [],
  reserve: { windowDays: 14, dataDays: 0, measured: false, accounts: [] },
  pool: { launches: { kind: 'steady' }, interactive: { kind: 'steady' }, throttle: { kind: 'steady' }, inputs: { slope7dPctPerH: null, slope5hPctPerH: null, windowMinutes: 120, accountsWithoutBurn: [] } },
  openrouter: null,
  series: {},
})

describe('capacityView forecast at reset', () => {
  it('adds the 7-day burn over the hours left to the reset', () => {
    const [team] = capacityView(runway([pool('k-team', 'Team 2', 69, 26, 0.5)]), new Date(NOW)).pools
    expect(team).toMatchObject({ usedPct: 69, forecastPct: 82, forecastOut: false })
  })

  it('reads out when the forecast reaches 100%, and holds the bar at 100', () => {
    const [ultra] = capacityView(runway([pool('k-ultra', 'Ultra', 70, 42, 0.8)]), new Date(NOW)).pools
    expect(ultra).toMatchObject({ forecastPct: 100, forecastOut: true })
  })

  it('reads out for a pool already at 100%', () => {
    const [team] = capacityView(runway([pool('k-team', 'Team 1', 100, 2, null)]), new Date(NOW)).pools
    expect(team).toMatchObject({ forecastPct: 100, forecastOut: true })
  })

  it('has no forecast when the hub has no 7-day burn for the pool', () => {
    const [team] = capacityView(runway([pool('k-team', 'Team 2', 40, 30, null)]), new Date(NOW)).pools
    expect(team).toMatchObject({ forecastPct: null, forecastOut: false })
  })

  it('never forecasts below the usage now', () => {
    const [team] = capacityView(runway([pool('k-team', 'Team 2', 40, 30, -0.4)]), new Date(NOW)).pools
    expect(team).toMatchObject({ forecastPct: 40, forecastOut: false })
  })
})

// The owner, 2026-12-03: the OpenRouter row read `$1` while OpenRouter's own key said $1.85 spent that week, because the
// panel rounded the spend to whole dollars. It reads to the cent, so a spend under a dollar is not `$0`.
describe('capacityView OpenRouter spend', () => {
  const withOpenRouter = (usdLeft: number): RunwayResponse => ({
    ...runway([]),
    openrouter: { kind: 'steady', usdLeft, allowanceUsd: 50, usdPerHour: 0.02, hours: null, label: '' },
  })

  it('reads the week spend to the cent, not in whole dollars', () => {
    expect(capacityView(withOpenRouter(48.15), new Date(NOW)).openrouter).toEqual({ spendUsd: 1.85, spendText: '$1.85' })
  })

  it('reads a spend under a dollar as cents, not $0', () => {
    expect(capacityView(withOpenRouter(49.58), new Date(NOW)).openrouter?.spendText).toBe('$0.42')
  })
})
