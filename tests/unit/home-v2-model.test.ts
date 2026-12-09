// docketship#5078 (reqts/home-hierarchy.md, Done when): pace, bar, quality and heat functions of the /v2 home.
import { describe, expect, it } from 'vitest'
import { byRepoView, fleetView, heatStep, movingChartOf, multipleView, needsView, paceView, qualityView, sparkPoints, statusView } from '../../src/page/v2/model.js'
import type { AttentionRow } from '../../src/core/attention.js'
import { needsSelect } from '../../src/core/needs-counts.js'
import { needsStatus } from '../../src/page/v2/needs-v2-model.js'
import type { ScorecardDay } from '../../src/core/scorecard.js'

describe('paceView', () => {
  it('reads 25 against a normal of 8 as ▲ 3.1× in green', () => {
    const p = paceView(25, 8)
    expect(p.text).toBe('▲ 3.1×')
    expect(p.tone).toBe('green')
    expect(p.count).toBe('25 vs 8')
  })
  it('draws 12 against 1 at the 4× cap', () => {
    expect(paceView(12, 1).bar).toBe(1)
    expect(paceView(12, 1).text).toBe('▲ 12×')
  })
  it('reads inside the 10% tolerance as ink and below it as red', () => {
    expect(paceView(86, 89).tone).toBe('ink')
    expect(paceView(2, 8).tone).toBe('red')
    expect(paceView(2, 8).text.startsWith('▼')).toBe(true)
  })
  it('reads a normal of 0 as a dash with an empty bar', () => {
    expect(paceView(3, 0)).toMatchObject({ text: '–', bar: 0 })
  })
})

const day = (metric: ScorecardDay['metric'], d: string, hits: number, total: number): ScorecardDay => ({ repo: 'a/b', day: d, metric, hits, total, sumMs: 0 })
const TODAY = '2026-12-01'
describe('qualityView', () => {
  const base = [day('fix-first-try', TODAY, 86, 100), day('fix-first-try', '2026-11-25', 89, 100), day('hands-off-merge', TODAY, 65, 65)]
  it('reads HOLDING in ink inside the tolerance with no reverts', () => {
    const q = qualityView(base, TODAY)
    expect(q).toMatchObject({ state: 'HOLDING', tone: 'ink' })
    expect(q?.text).toBe('86% fixed first try (normal 89%) · 0 of 65 reverted')
  })
  it('reads SLIPPING in amber outside it', () => {
    expect(qualityView([day('fix-first-try', TODAY, 50, 100), day('fix-first-try', '2026-11-25', 89, 100), day('hands-off-merge', TODAY, 65, 65)], TODAY)).toMatchObject({ state: 'SLIPPING', tone: 'amber' })
  })
  // docketship#5465: a better-than-normal rate is not slipping, and a missing fix reading is not the normal's.
  it('reads HOLDING when today beats the normal by more than 10%', () => {
    const q = qualityView([day('fix-first-try', TODAY, 99, 100), day('fix-first-try', '2026-11-25', 89, 100), day('hands-off-merge', TODAY, 65, 65)], TODAY)
    expect(q).toMatchObject({ state: 'HOLDING', tone: 'ink' })
    expect(q?.text).toBe('99% fixed first try (normal 89%) · 0 of 65 reverted')
  })
  it('still reads SLIPPING more than 10% below the normal', () => {
    expect(qualityView([day('fix-first-try', TODAY, 79, 100), day('fix-first-try', '2026-11-25', 89, 100), day('hands-off-merge', TODAY, 65, 65)], TODAY)?.state).toBe('SLIPPING')
  })
  it('shows a dash and "0 fixes today" when no first Fix launch ran today, not the normal as today', () => {
    const q = qualityView([day('fix-first-try', TODAY, 0, 0), day('fix-first-try', '2026-11-25', 89, 100), day('hands-off-merge', TODAY, 65, 65)], TODAY)
    expect(q).toMatchObject({ state: 'HOLDING', fixed: '–', normal: '89%', fixRunsToday: 0, fixMultiple: null, fixPoints: null })
    expect(q?.text).toBe('0 fixes today (normal 89%) · 0 of 65 reverted')
  })
  it('names the 14 days before when REVERTS stands on a revert that is not today', () => {
    const q = qualityView([...base, day('merge-reverted', '2026-11-26', 2, 2)], TODAY)
    expect(q).toMatchObject({ state: 'REVERTS', reverted: 0, revertedNormal: 2 })
    expect(q?.text).toBe('86% fixed first try (normal 89%) · 0 of 65 reverted today, 2 in the 14 days before')
  })
  it('reads REVERTS in red with one revert', () => {
    expect(qualityView([...base, day('merge-reverted', '2026-11-26', 1, 1)], TODAY)).toMatchObject({ state: 'REVERTS', tone: 'red' })
  })
  it('is null with no rows', () => {
    expect(qualityView([], TODAY)).toBeNull()
  })
})

describe('heatStep', () => {
  it('gives an over-a-week cell with 1 item and a 2-7 day cell with 27 items a red step', () => {
    expect(heatStep(3, 1)).toBeGreaterThanOrEqual(4)
    expect(heatStep(2, 27)).toBeGreaterThanOrEqual(4)
  })
  it('keeps a lone fresh item cream and an empty cell null', () => {
    expect(heatStep(0, 1)).toBe(0)
    expect(heatStep(1, 0)).toBeNull()
  })
})

describe('heatStep on the mockup matrix', () => {
  // The locked mockup's cells: [age column, count, step] read off its colors (F0D88C, EDCB72, E9BC5E, E5A24A, C2452A, A8261F).
  const cells: Array<[number, number, number]> = [
    [2, 7, 3], [3, 2, 4], [0, 4, 0], [1, 2, 1], [2, 27, 5], [3, 1, 4], [0, 5, 1], [1, 3, 1], [2, 20, 4], [3, 5, 4], [1, 4, 1], [2, 2, 2],
  ]
  it.each(cells)('column %i with %i items is step %i', (column, count, step) => {
    expect(heatStep(column, count)).toBe(step)
  })
})

describe('byRepoView', () => {
  it('shortens a release blocker to the check that holds it', () => {
    const env = { series: { days: [], repos: [] }, workLeft: { days: 3, repos: [{ repo: 'a/b', days: 3, open: 4, perDay: 1 }] }, ci: [], releases: [{ repo: 'a/b', blocker: 'develop CI not green' }, { repo: 'a/c', blocker: 'staging smoke not passed' }] } as never
    const rows = byRepoView(env)
    expect(rows[0]?.release?.text).toBe('2 held')
    expect(rows[1]?.release?.text).toBe('held · develop CI')
  })
})

describe('byRepoView flags (#5465)', () => {
  const flags = (repos: Array<{ repo: string; open: number; perDay: number; recentPerDay?: number }>): Record<string, string | null | undefined> => {
    const env = { series: { days: [], repos: [] }, workLeft: { days: 3, repos: repos.map((r) => ({ days: 3, ...r })) }, ci: [], releases: [] } as never
    return Object.fromEntries(byRepoView(env).map((r) => [r.repo, r.flag]))
  }
  it('flags open work with nothing closed per day as STUCK, and a repo with nothing open as no flag', () => {
    expect(flags([{ repo: 'a/stuck', open: 4, perDay: 0 }, { repo: 'a/empty', open: 0, perDay: 0 }, { repo: 'a/busy', open: 4, perDay: 2 }])).toMatchObject({ stuck: 'STUCK', empty: null, busy: null })
  })
  it('keeps STUCK for open work with nothing closed in the last 3 days, and never flags a repo with nothing open', () => {
    expect(flags([{ repo: 'a/slow', open: 3, perDay: 1, recentPerDay: 0 }, { repo: 'a/done', open: 0, perDay: 1, recentPerDay: 0 }])).toMatchObject({ slow: 'STUCK', done: null })
  })
  it('draws a repo with nothing open and nothing closed faint (quiet), and a stuck one not', () => {
    const env = { series: { days: [], repos: [] }, workLeft: { days: 3, repos: [{ repo: 'a/empty', days: null, open: 0, perDay: 0 }, { repo: 'a/stuck', days: null, open: 2, perDay: 0 }] }, ci: [], releases: [] } as never
    expect(byRepoView(env).map((r) => [r.repo, r.quiet])).toEqual([['All repos', false], ['empty', true], ['stuck', false]])
  })
})

describe('statusView (#5465)', () => {
  const NOW = new Date('2026-12-01T12:00:00Z')
  const chip = (today: number, normal: number, deltaPct: number | null = 0) => ({ id: 'merges', label: 'Merges', state: 'ok', deltaPct, today, normal, day: '2026-12-01' })
  const envOf = (chips: unknown[], machinesDown: Array<{ machine: string; reason: string }> = []) => ({ chips, machinesDown, machines: [{ machine: 'A.local', state: 'ok', loadOne: 1, maxLoad: 12, cores: 4, loadPerCore: 0.2, cpuBusy: 0.5, freeMemoryPct: 40, slots: { total: 4, busy: 1, reserved: 0, waiting: 0 } }] }) as never
  const fleetOf = (env: ReturnType<typeof envOf>) => fleetView(env, null, null)
  const view = (env: ReturnType<typeof envOf> | null, fleet: ReturnType<typeof fleetView> | null) => statusView(env, fleet, null, null, NOW)

  it('reads MOVING with a PR-rate reading, no machine down and PRs landing', () => {
    const env = envOf([chip(8, 8)])
    expect(view(env, fleetOf(env))).toMatchObject({ state: 'MOVING', parts: ['1 of 4 threads busy', 'PRs landing at +0% of normal'] })
  })
  it('reads STALLED when no PR landed against a normal above 0', () => {
    const env = envOf([chip(0, 8, -100)])
    expect(view(env, fleetOf(env))?.state).toBe('STALLED')
  })
  it('never reads MOVING when the environment has no PR-rate chip', () => {
    const env = envOf([])
    const v = view(env, fleetOf(env))
    expect(v?.state).toBe('UNKNOWN')
    expect(v?.parts).toContain('PR rate not read')
  })
  it('never reads MOVING while a machine is down', () => {
    const env = envOf([chip(8, 8)], [{ machine: 'B.local', reason: 'agent not connected' }])
    const v = view(env, fleetOf(env))
    expect(v?.state).toBe('DEGRADED')
    expect(v?.parts).toContain('1 machine down')
  })
  it('reads IDLE when today and the normal are both 0', () => {
    const env = envOf([chip(0, 0, null)])
    expect(view(env, fleetOf(env))?.state).toBe('IDLE')
  })
  it('draws the fleet part alone when only the fleet read answered', () => {
    const v = view(null, fleetOf(envOf([])))
    expect(v).not.toBeNull()
    expect(v?.state).toBe('UNKNOWN')
    expect(v?.parts).toEqual(['1 of 4 threads busy', 'environment not read'])
  })
  it('draws the PR rate alone when only the environment read answered', () => {
    const v = view(envOf([chip(8, 8, 25)]), null)
    expect(v?.state).toBe('MOVING')
    expect(v?.parts).toEqual(['PRs landing at +25% of normal'])
  })
  it('is null before either read answers', () => {
    expect(view(null, null)).toBeNull()
  })
})

describe('Moving rows (E2)', () => {
  it('draws a multiple of 12 at the 4x cap and colors 3.1x green', () => {
    expect(multipleView(12).bar).toBe(1)
    expect(multipleView(25 / 8)).toMatchObject({ tone: 'green', arrow: '▲', value: '3.1×' })
  })
  it('reads Fixed 1st try at 86% against 89% as -3 points, inside the tolerance', () => {
    const days = [day('fix-first-try', TODAY, 86, 100), day('fix-first-try', '2026-11-25', 89, 100), day('hands-off-merge', TODAY, 65, 65), day('hands-off-merge', '2026-11-25', 96, 96)]
    const q = qualityView(days, TODAY)
    expect(q?.fixPoints).toBe(-3)
    expect(multipleView(q?.fixMultiple ?? 0).tone).toBe('ink')
    expect(q).toMatchObject({ reverted: 0, merged: 65, revertedNormal: 0, mergedNormal: 96 })
  })
})

// docketship#5083: the By repo sparklines and the Moving chart read the hub's 14-day series.
const DAYS = Array.from({ length: 14 }, (_, i) => `2026-11-${String(17 + i).padStart(2, '0')}`)
const counts = (...tail: number[]): number[] => [...Array.from({ length: 14 - tail.length }, () => 0), ...tail]

describe('sparkPoints', () => {
  it('spreads 14 days over x 0 to 120 and puts the busiest day at y 2 and an empty day at y 17', () => {
    const points = sparkPoints(counts(2, 4))
    expect(points).toHaveLength(14)
    expect(points[0]).toEqual([0, 17])
    expect(points[12]).toEqual([110.8, 9.5])
    expect(points[13]).toEqual([120, 2])
  })
  it('draws a series of zeros as a flat line at y 17', () => {
    expect(sparkPoints(counts()).every(([, y]) => y === 17)).toBe(true)
  })
})

describe('byRepoView series (#5083)', () => {
  const env = {
    series: { days: DAYS, repos: [{ repo: 'a/b', prs: counts(2, 4), issues: counts(0, 1) }, { repo: 'a/c', prs: counts(0, 2), issues: counts() }] },
    workLeft: { days: 3, repos: [{ repo: 'a/b', days: 3, open: 4, perDay: 1 }, { repo: 'a/c', days: 3, open: 1, perDay: 1 }, { repo: 'a/idle', days: null, open: 0, perDay: 0 }] }, ci: [], releases: [],
  } as never
  it('gives each repo its own lines, the All repos row the sum, and a repo with no counts a flat line', () => {
    const rows = byRepoView(env)
    expect(rows.map((r) => r.repo)).toEqual(['All repos', 'b', 'c', 'idle'])
    expect(rows[1]?.sparks?.prs[13]).toEqual([120, 2])
    expect(rows[2]?.sparks?.prs[13]).toEqual([120, 2])
    // All repos: 4 + 2 = 6 PRs on the last day, the busiest.
    expect(rows[0]?.sparks?.prs[13]).toEqual([120, 2])
    expect(rows[0]?.sparks?.prs[12]).toEqual([110.8, 12])
    expect(rows[3]?.sparks?.prs.every(([, y]) => y === 17)).toBe(true)
  })
  it('reads no sparks while the series has no days', () => {
    expect(byRepoView({ ...(env as object), series: { days: [], repos: [] } } as never).every((r) => r.sparks === null)).toBe(true)
  })
})

describe('movingChartOf', () => {
  it('draws each day as a multiple of the median of the 14 days: the median at y 83.5, half of it at 95.5, twice it at 59.6', () => {
    const chart = movingChartOf({ days: DAYS, repos: [{ repo: 'a/b', prs: [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 4], issues: counts() }] })
    expect(chart?.prs?.[0]).toEqual([0, 83.5])
    expect(chart?.prs?.[12]).toEqual([369.2, 95.5])
    expect(chart?.prs?.[13]).toEqual([400, 59.6])
  })
  it('stops a line at the 4x cap (y 11.7)', () => {
    const chart = movingChartOf({ days: DAYS, repos: [{ repo: 'a/b', prs: counts(), issues: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 9] }] })
    expect(chart?.stories?.[13]).toEqual([400, 11.7])
  })
  it('sums the repos, divides a sparse series by its mean, and drops a line with nothing in 14 days', () => {
    const chart = movingChartOf({ days: DAYS, repos: [{ repo: 'a/b', prs: counts(0, 2), issues: counts() }, { repo: 'a/c', prs: counts(0, 2), issues: counts() }] })
    // 4 PRs over 14 days, median 0: the mean (4/14) is the normal, so the busy day is 14x and stops at the 4x cap; an empty day is 0x.
    expect(chart?.prs?.[13]).toEqual([400, 11.7])
    expect(chart?.prs?.[0]).toEqual([0, 107.4])
    expect(chart?.stories).toBeNull()
  })
  it('reads null while the series has no days', () => {
    expect(movingChartOf({ days: [], repos: [] })).toBeNull()
  })
})

// docketship#5469: Home's Needs you card and the Needs page count the same rows, so one selector (`needsSelect`) feeds both.
describe('one needs selector for Home and Needs (#5469)', () => {
  const NOW = Date.parse('2026-12-07T12:00:00Z')
  const row = (key: string, need: string, updatedAt: string, label = 'Review it', question = ''): AttentionRow => ({
    key, kind: 'pr', repo: 'acme/app', title: key, updatedAt, threadUrl: null,
    presentation: { need, label, primary: 'merge', actions: [{ op: 'merge' }], ...(question === '' ? {} : { decision: { question, why: '', options: [] } }) },
  } as unknown as AttentionRow)
  const rows = [
    row('pr:acme/app#1', 'review', '2026-11-20T00:00:00Z'),
    row('pr:acme/app#2', 'review', '2026-12-06T00:00:00Z'),
    row('pr:acme/app#3', 'review', '2026-11-20T00:00:00Z', 'Waiting on djcurran'),
    row('pr:acme/app#4', 'fix', '2026-11-20T00:00:00Z'),
  ]

  it('counts a not-yours card over a week in neither Home nor Needs, so overWeek matches', () => {
    const selected = needsSelect(rows, {}, NOW)
    const home = needsView(rows.filter((r) => r.presentation.need !== 'fix'), {}, NOW)
    expect(selected.counts.overWeek).toBe(1)
    expect(home?.overWeek).toBe(selected.counts.overWeek)
    expect(needsStatus(selected.queue, NOW).overWeek).toBe(selected.counts.overWeek)
  })

  it('gives the same total, Do now and not-yours on Home, the status line and the tabs', () => {
    const selected = needsSelect(rows, {}, NOW)
    const home = needsView(rows.filter((r) => r.presentation.need !== 'fix'), {}, NOW)
    const status = needsStatus(selected.queue, NOW)
    expect(selected.counts.total).toBe(3)
    expect(home?.waiting).toBe(3)
    expect(home?.doNow).toBe(selected.counts.doNow)
    expect(status.doNow).toBe(selected.counts.doNow)
    expect(status.notYours).toBe(selected.counts.notYours)
    expect(selected.counts.fixes).toBe(1)
    const tabTotal = Object.values(selected.counts.buckets).reduce((a, b) => a + b, 0)
    expect(tabTotal).toBe(selected.counts.total)
  })

  it('folds two rows that share a question into one card, and counts that one card once', () => {
    const twins = [row('pr:acme/app#7', 'answer', '2026-12-01T00:00:00Z', 'Ask', 'Merge PR #7?'), row('pr:acme/app#8', 'answer', '2026-12-02T00:00:00Z', 'Ask', 'Merge PR #7?')]
    const selected = needsSelect(twins, {}, NOW)
    expect(selected.queue).toHaveLength(1)
    expect(selected.counts.total).toBe(1)
  })
})
