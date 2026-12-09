import { describe, expect, it } from 'vitest'
import { DEFAULT_TABLE } from '../../src/model-select/table.js'
import { FULL_PROFILE, PROVIDER_PROFILES, profileFor } from '../../src/core/provider-profile.js'
import { LANES, CATEGORIES } from '../../src/model-select/types.js'

describe('provider capability profiles (docketship#1076)', () => {
  it('every cell of the default model table resolves to a profile', () => {
    for (const tier of CATEGORIES) for (const lane of LANES) {
      const cell = DEFAULT_TABLE[tier][lane]
      const profile = profileFor(cell)
      expect(profile, `${tier}/${lane} ${cell.instanceId} ${cell.model}`).toBeDefined()
      expect(Object.keys(profile).sort()).toEqual(['askTool', 'mcp', 'slashGoal', 'stopHook'])
    }
  })

  it('claudeAgent has every capability and opencode has none', () => {
    expect(PROVIDER_PROFILES.claudeAgent).toEqual({ slashGoal: true, stopHook: true, askTool: true, mcp: true })
    expect(PROVIDER_PROFILES.opencode).toEqual({ slashGoal: false, stopHook: false, askTool: false, mcp: false })
  })

  it('the table routes menial on the openrouter lane to opencode (no capability) and menial, daily and deep on the claude lane to claudeAgent', () => {
    expect(profileFor(DEFAULT_TABLE.menial.openrouter)).toEqual(PROVIDER_PROFILES.opencode)
    expect(profileFor(DEFAULT_TABLE.menial.claude)).toEqual(PROVIDER_PROFILES.claudeAgent)
    expect(profileFor(DEFAULT_TABLE['daily-coding'].claude)).toEqual(PROVIDER_PROFILES.claudeAgent)
    expect(profileFor(DEFAULT_TABLE.deep.openrouter)).toEqual(PROVIDER_PROFILES.opencode)
  })

  it('a Claude account instance with another id is still a Claude provider, found by its model slug', () => {
    expect(profileFor({ instanceId: 'claude-work-2', model: 'claude-sonnet-5-5' })).toEqual(FULL_PROFILE)
  })

  it('a thread with no recorded model reads as the T3 default, Claude', () => {
    expect(profileFor(undefined)).toEqual(FULL_PROFILE)
  })

  it('an unknown provider reads as the strictest profile, so a brief never promises a hook or tool it may lack', () => {
    expect(profileFor({ instanceId: 'something-new', model: 'x/y' })).toEqual(PROVIDER_PROFILES.opencode)
  })
})
