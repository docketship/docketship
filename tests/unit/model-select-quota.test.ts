import { describe, expect, it } from 'vitest'
import { blockedLanes, laneOfInstance, openRouterHasRoom, type LaneEvent } from '../../src/model-select/quota.js'
import { laneFrom } from '../../src/model-select/lane.js'
import { quotaOf } from '../../src/core/quota-error.js'
import { selectModel, type SelectDeps } from '../../src/model-select/select.js'

const OPENROUTER_CREDIT =
  "This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 5854. To increase, visit https://openrouter.ai/workspaces/default/keys/abc and adjust the key's weekly limit"
const NOW = new Date('2026-10-24T20:00:00.000Z')
const acct = (p: number | null, active = false) => ({ name: active ? 'x (active)' : 'x', sevenDayPercent: p })

describe('quotaOf', () => {
  it('reads the OpenRouter credit text as a quota error on the openrouter lane', () => {
    expect(quotaOf(OPENROUTER_CREDIT, NOW)).toEqual({ lane: 'openrouter', resetAt: null })
  })
  it('reads "Usage limit reached" as a quota error on the openrouter lane', () => {
    expect(quotaOf('Usage limit reached', NOW)).toEqual({ lane: 'openrouter', resetAt: null })
  })
  it('reads the reset instant out of an OpenRouter key-limit error', () => {
    expect(quotaOf('Key limit exceeded (weekly limit). $50.02 of $50.00 used; resets 2026-10-26T00:00:00.000Z.', NOW)).toEqual({ lane: 'openrouter', resetAt: '2026-10-26T00:00:00.000Z' })
  })
  it("reads the Claude weekly limit and resolves \"resets 8am\" to the next 8am after the error", () => {
    const q = quotaOf("You've hit your weekly limit · resets 8am", NOW)
    expect(q?.lane).toBe('claude')
    const reset = Date.parse(q?.resetAt ?? '')
    expect(reset).toBeGreaterThan(NOW.getTime())
    expect(reset - NOW.getTime()).toBeLessThanOrEqual(24 * 3_600_000)
    expect(new Date(reset).getHours()).toBe(8)
  })
  it('leaves the reset unknown when a clock-only reset comes with an invalid `now` (docketship#2059)', () => {
    expect(quotaOf('You hit your weekly limit. resets 8am', new Date('not a date'))).toEqual({ lane: 'claude', resetAt: null })
  })
  it('reads the Claude session limit and resolves the next 1:40pm after the failure', () => {
    const error = "You've hit your session limit · resets 1:40pm (America/New_York)"
    const before = new Date(2026, 9, 28, 13, 0)
    const after = new Date(2026, 9, 28, 14, 0)
    expect(quotaOf(error, before)).toEqual({ lane: 'claude', resetAt: new Date(2026, 9, 28, 13, 40).toISOString() })
    expect(quotaOf(error, after)).toEqual({ lane: 'claude', resetAt: new Date(2026, 9, 29, 13, 40).toISOString() })
  })
  it('reads the T3 Claude API rate-limit error without inventing a reset', () => {
    expect(quotaOf('Claude API rate limit reached. Try again later.', NOW)).toEqual({ lane: 'claude', resetAt: null })
  })
  it('returns null for an error that is not a quota error', () => {
    expect(quotaOf('spawn ENOENT', NOW)).toBeNull()
    expect(quotaOf('the tests failed', NOW)).toBeNull()
    expect(quotaOf('', NOW)).toBeNull()
  })
})

describe('laneOfInstance', () => {
  it('maps the provider instance a thread ran on to its lane', () => {
    expect(laneOfInstance('opencode')).toBe('openrouter')
    expect(laneOfInstance('claudeAgent')).toBe('claude')
    // #808: an account instance (`claudeAgent_example-org`) is the same Claude lane, so its quota failure blocks the lane.
    expect(laneOfInstance('claudeAgent_example-org')).toBe('claude')
    expect(laneOfInstance('codex')).toBeNull()
  })
})

describe('blockedLanes', () => {
  const quota = (lane: LaneEvent['lane'], at: string, resetAt: string | null = null): LaneEvent => ({ lane, kind: 'quota', at, resetAt })
  const ok = (lane: LaneEvent['lane'], at: string): LaneEvent => ({ lane, kind: 'ok', at, resetAt: null })

  it('blocks a lane after one quota failure, until its reset time', () => {
    const events = [quota('openrouter', '2026-10-24T19:00:00.000Z', '2026-10-26T00:00:00.000Z')]
    expect(Object.keys(blockedLanes(events, NOW))).toEqual(['openrouter'])
    expect(blockedLanes(events, new Date('2026-10-26T00:00:01.000Z'))).toEqual({})
  })
  it('holds a lane with no known reset for an hour, then lets one launch probe it', () => {
    const events = [quota('claude', '2026-10-24T19:30:00.000Z')]
    expect(Object.keys(blockedLanes(events, NOW))).toEqual(['claude'])
    expect(blockedLanes(events, new Date('2026-10-24T20:30:01.000Z'))).toEqual({})
  })
  it('unblocks a lane when a later launch on it succeeded', () => {
    const events = [quota('openrouter', '2026-10-24T19:00:00.000Z', '2026-10-26T00:00:00.000Z'), ok('openrouter', '2026-10-24T19:30:00.000Z')]
    expect(blockedLanes(events, NOW)).toEqual({})
  })
  it('keeps a lane blocked when the success predates the failure', () => {
    const events = [ok('openrouter', '2026-10-24T18:00:00.000Z'), quota('openrouter', '2026-10-24T19:00:00.000Z', '2026-10-26T00:00:00.000Z')]
    expect(Object.keys(blockedLanes(events, NOW))).toEqual(['openrouter'])
  })
  it('blocks each lane on its own', () => {
    const events = [quota('openrouter', '2026-10-24T19:00:00.000Z', '2026-10-26T00:00:00.000Z'), quota('claude', '2026-10-24T19:10:00.000Z', '2026-10-25T08:00:00.000Z')]
    expect(Object.keys(blockedLanes(events, NOW)).sort()).toEqual(['claude', 'openrouter'])
  })
})

describe('openRouterHasRoom', () => {
  it('is false when the key cannot afford one launch max_tokens', () => {
    expect(openRouterHasRoom({ limitRemaining: 0.01 }, 131072, 3)).toBe(false)
  })
  it('is true when the key can afford it, or has no limit', () => {
    expect(openRouterHasRoom({ limitRemaining: 5 }, 131072, 3)).toBe(true)
    expect(openRouterHasRoom({ limitRemaining: null }, 131072, 3)).toBe(true)
  })
  it('is true when the key was not read: unknown credit is not empty credit', () => {
    expect(openRouterHasRoom(null, 131072, 3)).toBe(true)
  })
})

describe('laneFrom with the OpenRouter key credit', () => {
  it('does not pick openrouter when the remaining credit is below one launch max_tokens', () => {
    const choice = laneFrom([acct(95, true)], 70, { openRouterRoom: false })
    expect(choice.lane).toBe('claude')
    expect(choice.note).toMatch(/openrouter key/i)
  })
  it('still picks openrouter when the key has room', () => {
    expect(laneFrom([acct(95, true)], 70, { openRouterRoom: true }).lane).toBe('openrouter')
  })
})

describe('selectModel with blocked lanes and key credit', () => {
  const swap = (percent: number) => `Accounts:\n  1: a@x (active)\n     ├ 7d:     ${percent}%\n`
  const deps = (over: Partial<SelectDeps> = {}): SelectDeps => ({
    env: {},
    fetch: async () => new Response('{}'),
    runSwap: async () => swap(90),
    issueText: async () => ({ title: 't', body: 'Triage: Standard' }),
    config: { overflow: true },
    ...over,
  })
  const input = { repo: 'o/r', number: 1, title: 't' }

  it('skips a blocked openrouter lane and picks the Claude cell', async () => {
    const s = await selectModel(deps({ blockedLanes: () => ({ openrouter: { until: '2026-10-26T00:00:00.000Z' } }) }), input)
    expect(s.lane).toBe('claude')
    expect(s.modelSelection.instanceId).toBe('claudeAgent')
    expect(s.notes.join(' ')).toMatch(/openrouter.*blocked/i)
  })
  it('skips a blocked Claude lane and picks the openrouter cell', async () => {
    const s = await selectModel(deps({ runSwap: async () => swap(10), blockedLanes: () => ({ claude: { until: '2026-10-25T08:00:00.000Z' } }) }), input)
    expect(s.lane).toBe('openrouter')
    expect(s.modelSelection.instanceId).toBe('opencode')
  })
  it('keeps the usage pick and says so when both lanes are blocked', async () => {
    const s = await selectModel(deps({ blockedLanes: () => ({ claude: { until: 'x' }, openrouter: { until: 'y' } }) }), input)
    expect(s.lane).toBe('openrouter')
    expect(s.notes.join(' ')).toMatch(/both lanes/i)
  })
  it('does not pick openrouter when the key credit is below one launch max_tokens', async () => {
    const s = await selectModel(deps({ openRouterKey: async () => ({ limitRemaining: 0.001 }) }), input)
    expect(s.lane).toBe('claude')
  })
  it('keeps openrouter when the key read fails', async () => {
    const s = await selectModel(deps({ openRouterKey: async () => { throw new Error('offline') } }), input)
    expect(s.lane).toBe('openrouter')
  })
})
