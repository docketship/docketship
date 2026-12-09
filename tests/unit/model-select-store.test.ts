import { describe, expect, it } from 'vitest'
import { DEFAULT_TABLE, tableFor } from '../../src/model-select/table.js'

describe('DEFAULT_TABLE openrouter lane', () => {
  it('runs menial on the DeepSeek V4 Flash alias low, daily on the GLM Flash alias high, deep on MiMo-V2.6-Pro thinking', () => {
    expect(DEFAULT_TABLE.menial.openrouter).toEqual({ instanceId: 'opencode', model: 'openrouter/~deepseek/deepseek-v4-flash-latest', options: [{ id: 'variant', value: 'low' }] })
    expect(DEFAULT_TABLE['daily-coding'].openrouter).toEqual({ instanceId: 'opencode', model: 'openrouter/~z-ai/glm-flash-latest', options: [{ id: 'variant', value: 'high' }] })
    expect(DEFAULT_TABLE.deep.openrouter).toEqual({ instanceId: 'opencode', model: 'openrouter/xiaomi/mimo-v2.6-pro', options: [{ id: 'variant', value: 'thinking' }] })
  })
  // #873: the daily tier is most autostarts, so Opus there made up 85% of one morning's cost.
  it('runs the claude lane on Sonnet 5.5 high for daily and Opus 5.5 xhigh for deep', () => {
    expect(DEFAULT_TABLE['daily-coding'].claude).toEqual({ instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', options: [{ id: 'effort', value: 'high' }] })
    expect(DEFAULT_TABLE.deep.claude).toEqual({ instanceId: 'claudeAgent', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'xhigh' }] })
    expect(tableFor(undefined).menial.claude).toEqual({ instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', options: [{ id: 'effort', value: 'low' }] })
  })
})
