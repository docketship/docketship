import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readOpenRouterKey } from '../../src/model-select/openrouter-key.js'
import { openRouterHasRoom } from '../../src/model-select/quota.js'
import { weekBaselineFile } from '../../src/model-select/week-baseline-store.js'
import { tmpDir } from '../helpers/tmp.js'
import { advanceBaseline, weekStartOf, weeklyFromConfig, type WeekBaseline } from '../../src/model-select/openrouter-week.js'

const real = JSON.parse(readFileSync(new URL('../fixtures/openrouter/key.json', import.meta.url), 'utf8')) as unknown
const answer = (body: unknown): typeof fetch => async () => new Response(JSON.stringify(body), { status: 200 })

describe('the real /api/v1/key fixture (#3316)', () => {
  it('carries the key weekly limit, weekly spend and reset instant', async () => {
    const key = await readOpenRouterKey({ apiKey: 'k', fetch: answer(real) })
    expect(key.limitRemaining).toBeCloseTo(49.87067469, 6)
    expect(key.usage).toBeCloseTo(112.962915414, 6)
    expect(key.weekly).toEqual({ source: 'key', allowanceUsd: 50, spendUsd: 0.12932531, remainingUsd: 49.87067469, resetsAt: '2026-11-16T00:00:00.000Z' })
  })
  it('reads a key with no weekly reset as having no key weekly budget', async () => {
    const key = await readOpenRouterKey({ apiKey: 'k', fetch: answer({ data: { limit: 50, limit_reset: null, limit_remaining: 12, usage: 105 } }) })
    expect(key).toEqual({ limitRemaining: 12, usage: 105 })
  })
})

describe('config fallback: this week spend against the allowance', () => {
  const monday = new Date(2026, 10, 9, 0, 0, 0) // Monday 2026-11-09 00:00 local
  it('allowance $20, week-start usage $105 and current usage $112.50 give $12.50 remaining', () => {
    const baseline: WeekBaseline = { weekStart: monday.toISOString(), usage: 105 }
    const { budget } = weeklyFromConfig({ allowanceUsd: 20, weekStarts: 'monday' }, 112.5, baseline, new Date(2026, 10, 11, 9, 0, 0))
    expect(budget).toMatchObject({ source: 'config', allowanceUsd: 20, spendUsd: 7.5, remainingUsd: 12.5 })
    expect(budget.resetsAt).toBe(new Date(2026, 10, 16, 0, 0, 0).toISOString())
  })
  it('the first reading after the week boundary resets the baseline', () => {
    const old: WeekBaseline = { weekStart: monday.toISOString(), usage: 105 }
    const after = new Date(2026, 10, 16, 0, 5, 0)
    const next = advanceBaseline(old, 130, after, 'monday')
    expect(next).toEqual({ weekStart: new Date(2026, 10, 16, 0, 0, 0).toISOString(), usage: 130 })
    const { budget } = weeklyFromConfig({ allowanceUsd: 20, weekStarts: 'monday' }, 131, next, after)
    expect(budget).toMatchObject({ spendUsd: 1, remainingUsd: 19 })
  })
  it('keeps the baseline inside the same week, and creates one when none is stored', () => {
    const old: WeekBaseline = { weekStart: monday.toISOString(), usage: 105 }
    expect(advanceBaseline(old, 110, new Date(2026, 10, 12), 'monday')).toBe(old)
    expect(advanceBaseline(null, 110, new Date(2026, 10, 12), 'monday')).toEqual({ weekStart: monday.toISOString(), usage: 110 })
  })
  it('floors remaining at 0 when spend passes the allowance', () => {
    const { budget } = weeklyFromConfig({ allowanceUsd: 5, weekStarts: 'monday' }, 120, { weekStart: monday.toISOString(), usage: 105 }, new Date(2026, 10, 12))
    expect(budget.remainingUsd).toBe(0)
  })
  it('finds the most recent week start for each weekday name', () => {
    const wed = new Date(2026, 10, 11, 15, 0, 0)
    expect(weekStartOf(wed, 'monday')).toEqual(new Date(2026, 10, 9, 0, 0, 0))
    expect(weekStartOf(wed, 'wednesday')).toEqual(new Date(2026, 10, 11, 0, 0, 0))
    expect(weekStartOf(wed, 'sunday')).toEqual(new Date(2026, 10, 8, 0, 0, 0))
  })
})

describe('readOpenRouterKey with the config fallback (#3316)', () => {
  const body = (usage: number) => ({ data: { limit: null, limit_reset: null, limit_remaining: null, usage } })
  const memory = (initial: WeekBaseline | null) => {
    let held = initial
    return {
      read: () => held,
      write: (b: WeekBaseline) => {
        held = b
      },
      held: () => held,
    }
  }
  const config = { allowanceUsd: 20, weekStarts: 'monday' as const }
  it('reads the week spend from the stored baseline', async () => {
    const store = memory({ weekStart: new Date(2026, 10, 9).toISOString(), usage: 105 })
    const key = await readOpenRouterKey({ apiKey: 'k', fetch: answer(body(112.5)), weekly: { config, store, now: () => new Date(2026, 10, 11, 9) } })
    expect(key.weekly).toMatchObject({ source: 'config', spendUsd: 7.5, remainingUsd: 12.5 })
    expect(store.held()?.usage).toBe(105)
  })
  it('stores the first reading after the boundary as the new baseline', async () => {
    const store = memory({ weekStart: new Date(2026, 10, 9).toISOString(), usage: 105 })
    const key = await readOpenRouterKey({ apiKey: 'k', fetch: answer(body(130)), weekly: { config, store, now: () => new Date(2026, 10, 16, 0, 5) } })
    expect(store.held()).toEqual({ weekStart: new Date(2026, 10, 16).toISOString(), usage: 130 })
    expect(key.weekly).toMatchObject({ spendUsd: 0, remainingUsd: 20 })
  })
  it('prefers the key own weekly budget over the config allowance', async () => {
    const store = memory(null)
    const key = await readOpenRouterKey({ apiKey: 'k', fetch: answer(real), weekly: { config, store, now: () => new Date(2026, 10, 11) } })
    expect(key.weekly?.source).toBe('key')
    expect(store.held()).toBeNull()
  })
})

describe('openRouterHasRoom with a weekly budget', () => {
  const week = (remainingUsd: number) => ({ source: 'config' as const, allowanceUsd: 20, spendUsd: 20 - remainingUsd, remainingUsd, resetsAt: null })
  it('is false when the weekly remaining is $0 and limit_remaining is $50', () => {
    expect(openRouterHasRoom({ limitRemaining: 50, weekly: week(0) }, 131072, 3)).toBe(false)
  })
  it('is true when the weekly remaining covers one launch', () => {
    expect(openRouterHasRoom({ limitRemaining: 50, weekly: week(12.5) }, 131072, 3)).toBe(true)
  })
})

describe('weekBaselineFile (#3316)', () => {
  it('writes a baseline, reads it back, and reads a missing file as none', () => {
    const dir = tmpDir('or-week-')
    const store = weekBaselineFile(join(dir, 'openrouter-week.json'))
    expect(store.read()).toBeNull()
    store.write({ weekStart: '2026-11-09T05:00:00.000Z', usage: 105 })
    expect(store.read()).toEqual({ weekStart: '2026-11-09T05:00:00.000Z', usage: 105 })
  })
})
