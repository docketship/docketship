// docketship#4098 (reqts/agent-scorecard.md, "Each repo has a drill-down with a 14-day trend"): what the drill-down draws, from the day rows and events of one repo. Pure.
import { describe, expect, it } from 'vitest'
import type { ScorecardDay, ScorecardEvent } from '../../src/core/scorecard.js'
import { drilldownView } from '../../src/core/scorecard-drilldown.js'

const REPO = 'acme/app'
const NOW = new Date('2026-11-24T12:00:00.000Z')
const row = (day: string, metric: ScorecardDay['metric'], hits: number, total: number, sumMs = 0): ScorecardDay => ({ repo: REPO, day, metric, hits, total, sumMs })
const event = (day: string, metric: ScorecardEvent['metric'], number: number, hit: boolean | null, extra: Partial<ScorecardEvent> = {}): ScorecardEvent => ({
  repo: REPO, day, metric, number, title: `PR ${number}`, detail: null, hit, sumMs: 0, url: `https://github.com/${REPO}/pull/${number}`, ...extra,
})

/** The normal: 74 of 100 over the days before today; today 7 of 12. */
const fixRows = [row('2026-11-21', 'fix-first-try', 2, 6), row('2026-11-18', 'fix-first-try', 72, 94), row('2026-11-24', 'fix-first-try', 7, 12)]

describe('drilldownView', () => {
  it('draws 14 bars, oldest first, ending on today, with a bar for a day that has no row', () => {
    const view = drilldownView(fixRows, [], REPO, NOW)
    const fix = view.metrics.find((m) => m.metric === 'fix-first-try')!
    expect(fix.bars).toHaveLength(14)
    expect(fix.bars[0]?.day).toBe('2026-11-11')
    expect(fix.bars[13]?.day).toBe('2026-11-24')
    expect(fix.bars.find((b) => b.day === '2026-11-12')).toMatchObject({ total: 0, share: null })
    expect(fix.axis).toEqual(['Nov 11', 'Nov 24'])
  })

  it('heads a metric with today\'s value and count, and calls out its normal and its lowest day', () => {
    const fix = drilldownView(fixRows, [], REPO, NOW).metrics.find((m) => m.metric === 'fix-first-try')!
    expect(fix.name).toBe('Fix worked on first try')
    expect(fix.headline).toBe('58% today · 7 of 12')
    expect(fix.tone).toBe('warn')
    expect(fix.callout).toBe('Normal over 14 days: 74%. Lowest day: Nov 21 (2 of 6).')
  })

  it('names answer time in minutes, and its slowest day', () => {
    const rows = [row('2026-11-20', 'answer-time', 0, 10, 10 * 52 * 60_000), row('2026-11-22', 'answer-time', 0, 2, 2 * 120 * 60_000), row('2026-11-24', 'answer-time', 0, 6, 6 * 38 * 60_000)]
    const answer = drilldownView(rows, [], REPO, NOW).metrics.find((m) => m.metric === 'answer-time')!
    expect(answer.headline).toBe('38 min today · 6 answered')
    expect(answer.callout).toBe('Normal over 14 days: 1.1 h. Slowest day: Nov 22 (2.0 h).')
  })

  it('heads a revert count once, and a rate under the 5-event floor with the floor', () => {
    const rows = [row('2026-11-18', 'merge-reverted', 1, 40), row('2026-11-24', 'merge-reverted', 0, 31), row('2026-11-24', 'fix-first-try', 3, 4)]
    const view = drilldownView(rows, [], REPO, NOW)
    expect(view.metrics.find((m) => m.metric === 'merge-reverted')?.headline).toBe('0 of 31 today')
    expect(view.metrics.find((m) => m.metric === 'fix-first-try')?.headline).toBe('5 events needed · 3 of 4')
  })

  it('lists the events behind the selected day, hits first, then misses, each newest PR first, and collapses a merge and its revert into one PR', () => {
    const events = [
      event('2026-11-24', 'fix-first-try', 4053, false, { detail: 'rerun or Fix 2' }),
      event('2026-11-24', 'fix-first-try', 4062, true, { detail: 'Fix 1, green' }),
      event('2026-11-24', 'fix-first-try', 4059, true),
      event('2026-11-23', 'fix-first-try', 4001, true),
      event('2026-11-24', 'merge-reverted', 5, false, { detail: 'auto-merged' }),
      event('2026-11-24', 'merge-reverted', 5, true, { detail: 'reverted' }),
    ]
    const view = drilldownView(fixRows, events, REPO, NOW)
    expect(view.eventsOf('fix-first-try', '2026-11-24').map((e) => `${e.verdict} #${e.number}`)).toEqual(['hit #4062', 'hit #4059', 'miss #4053'])
    expect(view.eventsOf('merge-reverted', '2026-11-24').map((e) => `${e.verdict} #${e.number} ${e.detail}`)).toEqual(['hit #5 reverted'])
    expect(view.eventsOf('fix-first-try', '2026-11-24')[0]).toMatchObject({ title: 'PR 4062', detail: 'Fix 1, green', url: 'https://github.com/acme/app/pull/4062' })
  })

  it('selects the first slipping metric on today, or the first metric when none slips', () => {
    expect(drilldownView(fixRows, [], REPO, NOW).selected).toEqual({ metric: 'fix-first-try', day: '2026-11-24' })
    const calm = [row('2026-11-18', 'hands-off-merge', 90, 100), row('2026-11-24', 'hands-off-merge', 15, 16)]
    expect(drilldownView(calm, [], REPO, NOW).selected).toEqual({ metric: 'hands-off-merge', day: '2026-11-24' })
  })

  it('draws no metric for a repo with no rows, and ignores another repo\'s rows', () => {
    expect(drilldownView([{ ...row('2026-11-24', 'fix-first-try', 1, 1), repo: 'acme/other' }], [], REPO, NOW).metrics).toEqual([])
  })
})
