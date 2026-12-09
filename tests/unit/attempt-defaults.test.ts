// reqts/parallel-attempts.md, "The Start menu offers Start N attempts" (docketship#4105): the default fill for N attempts is the story tier's Claude-lane model, the same tier's
// OpenRouter-lane model, then the next tier up, from the auto-model table (reqts/auto-model-select.md).
import { describe, expect, it } from 'vitest'
import { attemptDefaults } from '../../src/model-select/attempt-defaults.js'
import { DEFAULT_TABLE } from '../../src/model-select/table.js'

describe('attemptDefaults', () => {
  it('fills 3 attempts from the daily tier: its Claude lane, its OpenRouter lane, then the deep tier\'s Claude lane', () => {
    expect(attemptDefaults(DEFAULT_TABLE, 'daily-coding', 3)).toEqual([DEFAULT_TABLE['daily-coding'].claude, DEFAULT_TABLE['daily-coding'].openrouter, DEFAULT_TABLE.deep.claude])
  })

  it('fills 2 attempts with the tier\'s two lanes', () => {
    expect(attemptDefaults(DEFAULT_TABLE, 'daily-coding', 2)).toEqual([DEFAULT_TABLE['daily-coding'].claude, DEFAULT_TABLE['daily-coding'].openrouter])
  })

  it('fills a 4th attempt with the next tier up\'s OpenRouter lane', () => {
    expect(attemptDefaults(DEFAULT_TABLE, 'daily-coding', 4)).toEqual([DEFAULT_TABLE['daily-coding'].claude, DEFAULT_TABLE['daily-coding'].openrouter, DEFAULT_TABLE.deep.claude, DEFAULT_TABLE.deep.openrouter])
  })

  it('takes the tier below as the next one for the deep tier, which has none above it', () => {
    expect(attemptDefaults(DEFAULT_TABLE, 'deep', 4)).toEqual([DEFAULT_TABLE.deep.claude, DEFAULT_TABLE.deep.openrouter, DEFAULT_TABLE['daily-coding'].claude, DEFAULT_TABLE['daily-coding'].openrouter])
  })

  it('returns copies, so a later edit of one attempt does not change the table', () => {
    const fill = attemptDefaults(DEFAULT_TABLE, 'daily-coding', 2)
    expect(fill[0]).not.toBe(DEFAULT_TABLE['daily-coding'].claude)
    expect(fill[0]).toEqual(DEFAULT_TABLE['daily-coding'].claude)
  })
})
