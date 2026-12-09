// docketship#5026: the agent reads T3's per-turn token counts as `threadUsage` samples: weighted tokens per turn, an hour of overlap between reads, and a `more` flag while a read is full.
import { describe, expect, it } from 'vitest'
import { createThreadUsageSampler, TURNS_PER_SAMPLE, weightedTokens, type TurnUsageRow } from '../../src/usage/turn-usage.js'

const row = (id: string, completedAt: string, over: Partial<TurnUsageRow> = {}): TurnUsageRow => ({
  id, thread_id: `thread-${id}`, instance_id: 'claude-team', completed_at: completedAt,
  input_tokens: 1000, cached_tokens: 800, cache_creation_tokens: 100, output_tokens: 50, other_input_tokens: 0, other_output_tokens: 0, ...over,
})

describe('weightedTokens', () => {
  it('counts uncached input, cache writes and output once and a cache read a tenth', () => {
    // 1000 input = 800 cached reads + 100 cache writes + 100 uncached: 100 + 100 + 80 + 50.
    expect(weightedTokens(row('a', '2026-11-30T00:00:00.000Z'))).toBeCloseTo(330, 5)
  })

  it('weights subagent input as cache reads, adds output, and reads missing fields as 0', () => {
    expect(weightedTokens({ input_tokens: null, cached_tokens: undefined, cache_creation_tokens: 'x', output_tokens: 10, other_input_tokens: 50, other_output_tokens: 7, has_subagents: 1 })).toBeCloseTo(22, 5)
  })

  it('ignores otherUsage when has_subagents is false/0 or when otherUsage carries cumulative multi-billion counters', () => {
    expect(weightedTokens(row('no-sub', '2026-11-23T22:29:35.838Z', { has_subagents: 0, other_input_tokens: 3_774_089_075, other_output_tokens: 10_505_109 }))).toBeCloseTo(330, 5)
    expect(weightedTokens(row('cum-sub', '2026-11-29T18:04:30.205Z', { has_subagents: 1, other_input_tokens: 1_202_957_799, other_output_tokens: 3_484_206 }))).toBeCloseTo(330, 5)
  })
})

describe('createThreadUsageSampler', () => {
  const NOW = new Date('2026-11-30T12:00:00.000Z')

  it('reads 15 days back first, then an hour before the newest turn it sent', () => {
    const asked: string[] = []
    const rows = [row('a', '2026-11-30T10:00:00.000Z')]
    const sampler = createThreadUsageSampler({ read: (since) => { asked.push(since); return rows }, now: () => NOW, machineId: 'alpha' })
    const first = sampler.next()
    expect(asked[0]).toBe('2026-11-15T12:00:00.000Z')
    expect(first?.sample).toMatchObject({ machineId: 'alpha', turns: [{ id: 'a', threadId: 'thread-a', instanceId: 'claude-team', at: '2026-11-30T10:00:00.000Z' }] })
    sampler.next()
    expect(asked[1]).toBe('2026-11-30T09:00:00.000Z')
  })

  it('returns nothing when no turn completed, and skips a row with no id or an unreadable time', () => {
    const sampler = createThreadUsageSampler({ read: () => [row('a', 'not a time'), row('b', '2026-11-30T10:00:00.000Z', { id: null })], now: () => NOW, machineId: 'alpha' })
    expect(sampler.next()).toBeUndefined()
  })

  it('says more is waiting when a read is full', () => {
    const full = Array.from({ length: TURNS_PER_SAMPLE }, (_, i) => row(`t${i}`, '2026-11-30T10:00:00.000Z'))
    const sampler = createThreadUsageSampler({ read: () => full, now: () => NOW, machineId: 'alpha' })
    expect(sampler.next()?.more).toBe(true)
    const short = createThreadUsageSampler({ read: () => full.slice(0, 3), now: () => NOW, machineId: 'alpha' })
    expect(short.next()?.more).toBe(false)
  })
})
