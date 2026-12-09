// docketship#5082 (reqts/v2-subpages.md, Stats): the numbers and ordering behind /v2/stats, from the hub's per-step statistics.
import { describe, expect, it } from 'vitest'
import type { StatRow } from '../../src/page/stats-types.js'
import { RULE_NAMES } from '../../src/core/model.js'
import { barWidth, stepDescription, threadSubject, durationText, FLAG_RATE, percentText, sideList, statsV2Model, statusParts, threadLabel } from '../../src/page/v2/stats-v2-model.js'

const row = (over: Partial<StatRow>): StatRow => ({
  kind: 'rule.nudge', step: 'rule', name: 'nudge', count: 4, medianMs: 0, p90Ms: 0, failureRate: 0, refusedRate: 0, loopRate: 0,
  threadIds: ['t1'], failedThreadIds: [], refusedThreadIds: [], loopThreadIds: [], ...over,
})

describe('stats-v2-model (docketship#5082)', () => {
  it('formats durations and percents as the current /stats page does', () => {
    expect(durationText(0)).toBe('0 ms')
    expect(durationText(376)).toBe('376 ms')
    expect(durationText(8200)).toBe('8.2 s')
    expect(durationText(11_400)).toBe('11 s')
    expect(percentText(0.694)).toBe('69%')
    expect(percentText(null)).toBe('n/a')
  })

  it("lists steps in the hub's order, worst first: failure rate, then count, then name", () => {
    const model = statsV2Model([
      row({ kind: 'b', count: 9 }),
      row({ kind: 'a', count: 9 }),
      row({ kind: 'many', count: 50 }),
      row({ kind: 'loopy', loopRate: 0.3 }),
      row({ kind: 'null-loop', loopRate: null }),
      row({ kind: 'fails', failureRate: 0.2 }),
    ])
    expect(model.steps.map((s) => s.kind)).toEqual(['fails', 'many', 'a', 'b', 'loopy', 'null-loop'])
  })

  it('flags a step at 10% or more: failing for its failure rate, looping for its loop rate', () => {
    expect(FLAG_RATE).toBe(0.1)
    const model = statsV2Model([row({ kind: 'f', failureRate: 0.1 }), row({ kind: 'g', failureRate: 0.099 }), row({ kind: 'l', loopRate: 0.13 }), row({ kind: 'n', loopRate: null })])
    const by = Object.fromEntries(model.steps.map((s) => [s.kind, s]))
    expect([by.f!.failing, by.g!.failing, by.l!.looping, by.n!.looping]).toEqual([true, false, true, false])
    expect(by.n!.loop).toBe('n/a')
  })

  it('names the steps, the failing count with its lowest rate, and the looping count in the status line', () => {
    const model = statsV2Model([row({ kind: 'a', failureRate: 0.69 }), row({ kind: 'b', failureRate: 0.14 }), row({ kind: 'c', failureRate: 0.02, loopRate: 0.33 }), row({ kind: 'd', loopRate: 0.13 })])
    expect(statusParts(model)).toEqual({ steps: 4, failing: 2, failingFrom: '14%', looping: 2, loopTracked: 4 })
    expect(statusParts(statsV2Model([row({})]))).toEqual({ steps: 1, failing: 0, failingFrom: null, looping: 0, loopTracked: 1 })
  })

  it('builds the Fails most and Loops most lists from the top four non-zero rates, with bars scaled to the next ten percent above the largest', () => {
    const rows = [69, 33, 33, 14, 5].map((p, i) => row({ kind: `f${i}`, failureRate: p / 100 })).concat([row({ kind: 'zero' })])
    const fails = sideList(statsV2Model(rows).steps, 'failure')
    expect(fails.map((s) => [s.kind, s.percent])).toEqual([['f0', '69%'], ['f1', '33%'], ['f2', '33%'], ['f3', '14%']])
    expect(fails[0]!.width).toBeCloseTo(98.5714, 3)
    expect(fails[1]!.width).toBeCloseTo(47.1428, 3)
    expect(sideList(statsV2Model([row({ loopRate: 0.33 }), row({ kind: 'x', loopRate: 0.03 })]).steps, 'loop')[0]!.width).toBeCloseTo(82.5, 3)
    expect(sideList(statsV2Model([row({})]).steps, 'failure')).toEqual([])
  })

  it('draws a bar at the rate in percent, capped at 100', () => {
    expect(barWidth(0.04)).toBe(4)
    expect(barWidth(1.5)).toBe(100)
  })

  it('labels a thread by its issue number when the id has one, else by the end of the id', () => {
    expect(threadLabel('#4011')).toBe('#4011')
    expect(threadLabel('4011')).toBe('#4011')
    expect(threadLabel('dk.c3Rvcnk6ZG9ja2V0.a2f4e3bf-7f12-4e29-9ec6-01a90bb8db42')).toBe('a2f4e3bf')
    expect(threadLabel('t1')).toBe('t1')
  })
})

describe('stats-v2-model thread subjects and step descriptions (docketship#5082)', () => {
  it('labels a thread by its subject when the hub knows one, else by the short id', () => {
    expect(threadSubject('dk.x.a2f4e3bf-7f12-4e29-9ec6-01a90bb8db42', { 'dk.x.a2f4e3bf-7f12-4e29-9ec6-01a90bb8db42': 'o/r#12' })).toBe('o/r#12')
    expect(threadSubject('dk.x.a2f4e3bf-7f12-4e29-9ec6-01a90bb8db42', {})).toBe('a2f4e3bf')
    expect(threadSubject('t1', undefined)).toBe('t1')
  })

  it('carries the subjects and recent failures into the step line', () => {
    const failure = { at: '2026-11-07T10:00:00.000Z', threadId: 't1', subject: 'o/r#1', outcome: 'failed', message: null }
    const step = statsV2Model([row({ subjects: { t1: 'o/r#1' }, recentFailures: [failure] })]).steps[0]!
    expect(step.subjects).toEqual({ t1: 'o/r#1' })
    expect(step.recentFailures).toEqual([failure])
    expect(statsV2Model([row({})]).steps[0]!.recentFailures).toEqual([])
  })

  it('describes the rule, delivery, launch, verb, t3 and budget steps in one sentence, and says so for an unknown one', () => {
    expect(stepDescription('delivery.settle-stalled')).toMatch(/^[A-Z].*\.$/)
    expect(stepDescription('rule.nudge')).toContain('nudge')
    expect(stepDescription('delivery.nudge')).toContain('nudge')
    expect(stepDescription('launch.start')).toContain('launch')
    expect(stepDescription('t3.run.end')).toContain('run')
    expect(stepDescription('budget.park')).toContain('budget')
    expect(stepDescription('verb.approve')).toContain('approve')
    expect(stepDescription('zzz.unknown')).toBe('A journal event of kind zzz.unknown.')
  })
})

describe('rule descriptions (UX audit 2026-12-04)', () => {
  const FALLBACK = /decided to act on a thread|the rule decided on to its thread/
  it('gives every rule id in RULE_NAMES its own sentence, for the rule and the delivery step', () => {
    for (const name of [...RULE_NAMES, 'park-waiting']) {
      expect(stepDescription(`rule.${name}`), name).not.toMatch(FALLBACK)
      expect(stepDescription(`rule.${name}`), name).toMatch(/^Rule [a-z-]+: [A-Z].*\.$/)
      expect(stepDescription(`delivery.${name}`), name).not.toMatch(FALLBACK)
    }
  })

  it('describes a heal:<invariant> rule by its prefix', () => {
    expect(stepDescription('rule.heal:closed-with-open-pr')).not.toMatch(FALLBACK)
    expect(stepDescription('rule.heal:closed-with-open-pr')).toContain('closed-with-open-pr')
  })
})

describe('stats-v2-model vacuous health and sample sizes (docketship#5461)', () => {
  it('writes a non-zero rate under 1% as <1% and keeps zero as 0%', () => {
    expect(percentText(0.004)).toBe('<1%')
    expect(percentText(0)).toBe('0%')
    expect(percentText(0.01)).toBe('1%')
  })

  it('counts the steps that track loops, so a window with none can say so', () => {
    expect(statusParts(statsV2Model([row({ loopRate: null }), row({ kind: 'b', loopRate: null })])).loopTracked).toBe(0)
    expect(statusParts(statsV2Model([row({ loopRate: null }), row({ kind: 'b', loopRate: 0 })])).loopTracked).toBe(1)
    expect(statusParts(statsV2Model([])).steps).toBe(0)
  })

  it('keeps a sub-1% failing step in Fails most, with its run count and the bar ceiling', () => {
    const fails = sideList(statsV2Model([row({ kind: 'tiny', count: 250, failureRate: 0.004 })]).steps, 'failure')
    expect(fails.map((l) => [l.kind, l.percent, l.sample, l.ceiling])).toEqual([['tiny', '<1%', '250 runs', 10]])
    expect(fails[0]!.width).toBeCloseTo(4, 5)
  })

  it('names the thread count as the sample of a Loops most line, and the ceiling as the next ten percent', () => {
    const loops = sideList(statsV2Model([row({ kind: 'l', loopRate: 0.33, threadIds: ['a'] }), row({ kind: 'm', loopRate: 0.1, threadIds: ['a', 'b'] })]).steps, 'loop')
    expect(loops.map((l) => [l.kind, l.sample, l.ceiling])).toEqual([['l', '1 thread', 40], ['m', '2 threads', 40]])
  })

  it('orders a step\'s threads failed first, then refused, then looped, then the rest, each with its outcome badges', () => {
    const step = statsV2Model([row({ threadIds: ['ok', 'loop', 'refused', 'both', 'failed'], failedThreadIds: ['failed', 'both'], refusedThreadIds: ['refused'], loopThreadIds: ['loop', 'both'] })]).steps[0]!
    expect(step.threads.map((t) => [t.id, t.outcomes])).toEqual([
      ['failed', ['failed']], ['both', ['failed', 'looped']], ['refused', ['refused']], ['loop', ['looped']], ['ok', []],
    ])
  })
})
