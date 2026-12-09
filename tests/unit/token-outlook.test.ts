// FRAME-14 (#1728): the pooled 5h headroom, the burn rate, when the tokens run out, and the 7d warning.
import { describe, expect, it } from 'vitest'
import type { ParsedAccount } from '../../src/tokens/cswap-parse.js'
import { pooledHeadroomOf, tokenOutlook, type TokenSample } from '../../src/tokens/outlook.js'

const NOW = new Date('2026-11-03T12:00:00.000Z')
const MIN = 60_000
const at = (min: number) => new Date(NOW.getTime() - min * MIN).toISOString()
const account = (index: number, over: Partial<ParsedAccount> = {}): ParsedAccount => ({ index, fiveHourUsedPct: 0, sevenDayUsedPct: 10, resetAt: null, needsLogin: false, lastSeenAt: null, sevenDayResetAt: null, models: [], ...over })
const sample = (min: number, pooled: number): TokenSample => ({ at: at(min), pooled })

describe('pooledHeadroomOf', () => {
  it('sums 100 minus 5h used over the accounts, skipping a needsLogin account and a null reading', () => {
    expect(pooledHeadroomOf([account(1, { fiveHourUsedPct: 0 }), account(2, { fiveHourUsedPct: 45 }), account(3, { needsLogin: true, fiveHourUsedPct: null }), account(4, { fiveHourUsedPct: null })])).toBe(155)
  })
})

describe('tokenOutlook burn', () => {
  it('is 20 %/h when samples 30 min apart drop pooled headroom from 120 to 110', () => {
    expect(tokenOutlook([sample(30, 120), sample(0, 110)], [account(1)], NOW).burnPctPerH).toBe(20)
  })
  it('is null under 30 min of samples', () => {
    expect(tokenOutlook([sample(20, 120), sample(0, 110)], [account(1)], NOW).burnPctPerH).toBeNull()
    expect(tokenOutlook([sample(0, 110)], [account(1)], NOW).burnPctPerH).toBeNull()
  })
  it('does not count a rise (a 5h reset) as negative burn', () => {
    expect(tokenOutlook([sample(60, 50), sample(30, 150), sample(0, 140)], [account(1)], NOW).burnPctPerH).toBe(10)
  })
})

describe('tokenOutlook tokensLastTo', () => {
  const samples = [sample(30, 120), sample(0, 110)] // 20 %/h
  it('is "after reset" when pooled headroom covers the burn until the next 5h reset', () => {
    // pooled 100 now, reset in 2 h: 40 needed
    const accounts = [account(1, { fiveHourUsedPct: 0, resetAt: new Date(NOW.getTime() + 2 * 60 * MIN).toISOString() })]
    expect(tokenOutlook(samples, accounts, NOW).tokensLastTo).toBe('after reset')
  })
  it('is the ISO time headroom runs out when it does not cover the burn to the reset', () => {
    // pooled 30, burn 20/h, reset in 4 h: runs out in 1.5 h
    const accounts = [account(1, { fiveHourUsedPct: 70, resetAt: new Date(NOW.getTime() + 4 * 60 * MIN).toISOString() })]
    expect(tokenOutlook(samples, accounts, NOW).tokensLastTo).toBe(new Date(NOW.getTime() + 90 * MIN).toISOString())
  })
  it('is null while the burn is unknown', () => {
    expect(tokenOutlook([sample(0, 110)], [account(1)], NOW).tokensLastTo).toBeNull()
  })
})

describe('tokenOutlook accounts', () => {
  it('sets sevenDayWarning when an account is past 85% of 7d, and not at 85', () => {
    expect(tokenOutlook([], [account(1, { sevenDayUsedPct: 86 })], NOW).sevenDayWarning).toBe(true)
    expect(tokenOutlook([], [account(1, { sevenDayUsedPct: 85 })], NOW).sevenDayWarning).toBe(false)
  })
  it('labels accounts Account N, shows leftPct, and shows lastSeenMin for a needsLogin account outside the pool', () => {
    const lastSeenAt = new Date(NOW.getTime() - 2 * 86_400_000).toISOString()
    const out = tokenOutlook([], [account(1, { fiveHourUsedPct: 45 }), account(3, { needsLogin: true, fiveHourUsedPct: null, sevenDayUsedPct: null, lastSeenAt })], NOW)
    expect(out.accounts).toEqual([
      { label: 'Account 1', leftPct: 55, resetAt: null, lastSeenMin: null },
      { label: 'Account 3', leftPct: null, resetAt: null, lastSeenMin: 2880 },
    ])
  })
})
