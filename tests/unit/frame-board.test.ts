// docketship#5091 (reqts/frame-dashboard-v2.md, "v2 look"): the frame server's `board` carries a `headline` block (the four numbers of the strip) and a `moving` block (the three pace rows and the
// quality line), computed with the functions the /v2 home runs (`fleetView`, `capacityView`, `movingRows`, `qualityView`). The `pace` block is gone; Moving replaces it.
import { describe, expect, it } from 'vitest'
import type { EnvView } from '../../packages/hub/src/env-service.js'
import type { AttentionRow } from '../../src/core/attention.js'
import type { ScorecardDay } from '../../src/core/scorecard.js'
import { boardOf } from '../../src/frame/board.js'
import type { RunwayResponse } from '../../src/usage/runway-response.js'

const NOW = new Date('2026-12-01T15:00:00.000Z')

const env: Pick<EnvView, 'machines' | 'chips' | 'ci' | 'workLeft' | 'releases'> = {
  machines: [
    { machine: 'alpha', state: 'hot', loadOne: 9, maxLoad: 8, cores: 4, loadPerCore: 2.25, cpuBusy: 0.99, freeMemoryPct: 25, slots: { total: 4, busy: 3, reserved: 1, waiting: 2 } },
    { machine: 'beta', state: 'ok', loadOne: 2, maxLoad: 8, cores: 4, loadPerCore: 0.5, cpuBusy: 0.55, freeMemoryPct: 50, slots: { total: 4, busy: 1, reserved: 1, waiting: 0 } },
  ],
  chips: [
    { id: 'merges', label: 'Merges', state: 'off', deltaPct: 212.5, today: 25, normal: 8, day: '2026-11-30' },
    { id: 'stories', label: 'Stories', state: 'off', deltaPct: -50, today: 2, normal: 4, day: '2026-11-30' },
  ],
  ci: [],
  releases: [],
  workLeft: { days: 7, estimate: false, addEpicBy: '2026-12-08', epics: [], repos: [] },
}

const needsRows: AttentionRow[] = [
  { repo: 'acme/app', key: 'story:acme/app#7', kind: 'story', title: 'Story 7', updatedAt: '2026-11-30T00:00:00Z', presentation: { need: 'answer' } },
  { repo: 'acme/app', key: 'story:acme/app#8', kind: 'story', title: 'Story 8', updatedAt: '2026-11-29T00:00:00Z', presentation: { need: 'approve' } },
]

/** One Claude account at 88% of its week with 3 days to its reset: past the 70% launch cap, so the margin before reset is negative. */
const runway: RunwayResponse = {
  accounts: [{ key: 'k', label: 'Team 1', kind: 'claude-subscription', sources: [], usdLeft: null, windows: [{ name: '7d', usedPct: 88, resetAt: new Date(NOW.getTime() + 3 * 86_400_000).toISOString() }], projection: null }],
  signInProblems: [], providers: [], machineProblems: [],
  reserve: { windowDays: 14, dataDays: 0, measured: false, accounts: [] },
  pool: { launches: { kind: 'steady' }, interactive: { kind: 'steady' }, throttle: { kind: 'steady' }, inputs: { slope7dPctPerH: 0.5, slope5hPctPerH: null, windowMinutes: 120, accountsWithoutBurn: [] } },
  openrouter: null,
  series: {},
}

const day = (metric: ScorecardDay['metric'], at: string, hits: number, total: number): ScorecardDay => ({ repo: 'acme/app', day: at, metric, hits, total, sumMs: 0 })

describe('boardOf: the headline strip (#5091)', () => {
  it('carries threads busy of total slots, the needs-you count, the days of work left and the capacity margin', () => {
    const board = boardOf({ env, runway, needsRows, bugs: 0, asks: 0, scorecard: null, now: NOW })
    expect(board.headline).toEqual({ busy: 4, total: 8, waiting: 2, daysLeft: 7, capacity: { text: '-3D', negative: true } })
  })

  it('leaves capacity null while /api/runway has not answered, and daysLeft null while the hub has no days yet', () => {
    const board = boardOf({ env: { ...env, workLeft: { ...env.workLeft, days: null } }, runway: null, needsRows: [], bugs: 0, asks: 0, scorecard: null, now: NOW })
    expect(board.headline).toEqual({ busy: 4, total: 8, waiting: 0, daysLeft: null, capacity: null })
  })

  it('reads 0 of 0 when no machine reports slots', () => {
    const board = boardOf({ env: { ...env, machines: env.machines.map((m) => ({ ...m, slots: null })) }, runway: null, needsRows: [], bugs: 0, asks: 0, scorecard: null, now: NOW })
    expect(board.headline.busy).toBe(0)
    expect(board.headline.total).toBe(0)
  })

  it('marks capacity not negative with days to spare', () => {
    const spare: RunwayResponse = { ...runway, accounts: [{ ...(runway.accounts[0] as RunwayResponse['accounts'][number]), windows: [{ name: '7d', usedPct: 10, resetAt: new Date(NOW.getTime() + 3 * 86_400_000).toISOString() }] }] }
    const board = boardOf({ env, runway: spare, needsRows, bugs: 0, asks: 0, scorecard: null, now: NOW })
    expect(board.headline.capacity?.negative).toBe(false)
    expect(board.headline.capacity?.text.startsWith('+')).toBe(true)
  })
})

describe('boardOf: the Moving block (#5091)', () => {
  it('has PRs landed, Stories closed and Epics closed from the three pace chips, each against its 14-day normal', () => {
    const { moving } = boardOf({ env, runway, needsRows, bugs: 0, asks: 0, scorecard: null, now: NOW })
    expect(moving.rows.map((r) => [r.id, r.label, r.today, r.normal])).toEqual([['merges', 'PRs landed', 25, 8], ['stories', 'Stories closed', 2, 4], ['epics', 'Epics closed', null, null]])
    expect(moving.rows[0]).toMatchObject({ tone: 'green', arrow: '▲', value: '3.1×', count: '25 vs 8' })
    expect(moving.rows[0]?.bar).toBeCloseTo(25 / 8 / 4, 5)
    expect(moving.rows[1]).toMatchObject({ tone: 'red', arrow: '▼', value: '0.5×', count: '2 vs 4', bar: 0.125 })
  })

  it('reads a dash with an empty bar for a chip the hub did not send', () => {
    const { moving } = boardOf({ env, runway, needsRows, bugs: 0, asks: 0, scorecard: null, now: NOW })
    expect(moving.rows[2]).toMatchObject({ arrow: '', value: '–', count: '–', bar: 0, tone: 'ink' })
  })

  it('has no quality line while the hub sent no scorecard', () => {
    expect(boardOf({ env, runway, needsRows, bugs: 0, asks: 0, scorecard: null, now: NOW }).moving.quality).toBeNull()
  })

  it('has a quality line from the scorecard: the first-try share against its normal, and the reverts against the merges', () => {
    const scorecard = [
      day('fix-first-try', '2026-12-01', 6, 7), day('fix-first-try', '2026-11-25', 8, 9),
      day('hands-off-merge', '2026-12-01', 9, 12), day('hands-off-merge', '2026-11-25', 40, 50),
      day('merge-reverted', '2026-12-01', 1, 12), day('merge-reverted', '2026-11-25', 2, 50),
    ]
    const { moving } = boardOf({ env, runway, needsRows, bugs: 0, asks: 0, scorecard, now: NOW })
    expect(moving.quality).toMatchObject({ fixed: '86%', normal: '89%', fixPoints: -3, reverted: 1, merged: 12, revertedNormal: 2, mergedNormal: 50 })
  })

  it('has no pace block: Moving replaces it', () => {
    expect('pace' in boardOf({ env, runway, needsRows, bugs: 0, asks: 0, scorecard: null, now: NOW })).toBe(false)
  })
})

describe('boardOf: what the one-grid page reads', () => {
  const board = (rows: AttentionRow[] = needsRows, over: Partial<typeof env> = {}, bugs = 0) => boardOf({ env: { ...env, ...over }, runway, needsRows: rows, bugs, asks: 0, scorecard: null, now: NOW })

  it('gives each machine its CPU and used memory as whole percents', () => {
    expect(board().health.machines.map((m) => [m.name, m.cpuPct, m.memPct])).toEqual([['Alpha', 99, 75], ['Beta', 55, 50]])
  })

  it('carries each machine\'s full name, which the hub\'s probe route takes', () => {
    const machines = env.machines.map((m) => ({ ...m, machine: `${m.machine}-2.local` }))
    expect(board(needsRows, { machines }).health.machines.map((m) => [m.name, m.machine])).toEqual([['Alpha-2', 'alpha-2.local'], ['Beta-2', 'beta-2.local']])
  })

  it('lists a machine with no reading after the ones that report, as silent when its agent is connected and offline when it is not', () => {
    const machinesDown = [{ machine: 'gamma.local', reason: 'agent connected \u00b7 no load reading yet' }, { machine: 'delta', reason: 'agent not connected \u00b7 last seen 20 min ago' }]
    const { machines } = boardOf({ env: { ...env, machinesDown }, runway, needsRows, bugs: 0, asks: 0, scorecard: null, now: NOW }).health
    expect(machines.map((m) => [m.name, m.state])).toEqual([['Alpha', 'hot'], ['Beta', 'ok'], ['Gamma', 'silent'], ['Delta', 'offline']])
    expect(machines[2]).toMatchObject({ machine: 'gamma.local', hot: false, cpuPct: null, memPct: null })
  })

  it('reads null, not 0, for a machine that reports no CPU or memory', () => {
    const machines = env.machines.map((m) => ({ ...m, cpuBusy: null, freeMemoryPct: null }))
    expect(board(needsRows, { machines }).health.machines.map((m) => [m.cpuPct, m.memPct])).toEqual([[null, null], [null, null]])
  })

  it('counts the held releases and the bugs', () => {
    expect(board(needsRows, {}, 8).needs.bugs).toBe(8)
    expect(board().health.releasesHeld).toBe(0)
  })

  it('counts a question once in the matrix when two rows ask it, so the bars add up to the headline count', () => {
    const story: AttentionRow = { repo: 'acme/app', key: 'story:acme/app#7', kind: 'story', title: 'Story 7', updatedAt: '2026-11-30T00:00:00Z', presentation: { need: 'answer' } }
    const { needs, headline } = board([story, { ...story }])
    expect(needs.matrix?.rows.reduce((n, r) => n + r.total, 0)).toBe(headline.waiting)
  })
})
