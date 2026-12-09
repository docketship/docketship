import { describe, expect, it } from 'vitest'
import type { ProviderInstance } from '../../src/config/config.js'
import { T3Error } from '../../src/t3/errors.js'
import { fallbackSelections, retryOnDisabledInstance } from '../../src/t3/provider-fallback.js'

const SONNET = 'claude-sonnet-5'
const OPUS = 'claude-opus-5-5'
const PROVIDERS: ProviderInstance[] = [
  { instanceId: 'claudeAgent_example-org', label: 'Example-org', models: [{ model: SONNET, label: 'Sonnet' }, { model: OPUS, label: 'Opus' }] },
  { instanceId: 'claudeAgent', label: 'Claude', models: [{ model: SONNET, label: 'Sonnet' }, { model: OPUS, label: 'Opus' }] },
  { instanceId: 'opencode', label: 'OpenRouter', models: [{ model: 'xiaomi/mimo-v2.6-pro', label: 'MiMo' }] },
]

describe('fallbackSelections (#1004)', () => {
  it('lists the same model on another instance first, family before other drivers', () => {
    const picks = fallbackSelections({ providers: PROVIDERS, selection: { instanceId: 'claudeAgent_example-org', model: SONNET }, rejected: 'claudeAgent_example-org' })
    expect(picks[0]).toEqual({ instanceId: 'claudeAgent', model: SONNET })
  })

  it('puts the repo default before any other instance when no instance lists the model', () => {
    const providers: ProviderInstance[] = [
      { instanceId: 'claudeAgent_example-org', label: 'Example-org', models: [{ model: OPUS, label: 'Opus' }] },
      { instanceId: 'opencode', label: 'OpenRouter', models: [{ model: 'xiaomi/mimo-v2.6-pro', label: 'MiMo' }] },
      { instanceId: 'claudeAgent', label: 'Claude', models: [{ model: SONNET, label: 'Sonnet' }] },
    ]
    const picks = fallbackSelections({
      providers,
      selection: { instanceId: 'claudeAgent_example-org', model: OPUS },
      rejected: 'claudeAgent_example-org',
      defaults: { instanceId: 'claudeAgent', model: SONNET },
    })
    expect(picks.map((p) => `${p.instanceId}:${p.model}`)).toEqual(['claudeAgent:claude-sonnet-5', 'opencode:xiaomi/mimo-v2.6-pro'])
  })

  it('ends at the first model of every other enabled instance when nothing lists the model', () => {
    const providers: ProviderInstance[] = [
      { instanceId: 'claudeAgent_example-org', label: 'Example-org', models: [{ model: OPUS, label: 'Opus' }] },
      { instanceId: 'opencode', label: 'OpenRouter', models: [{ model: 'xiaomi/mimo-v2.6-pro', label: 'MiMo' }, { model: 'other', label: 'Other' }] },
    ]
    const picks = fallbackSelections({ providers, selection: { instanceId: 'claudeAgent_example-org', model: OPUS, options: [{ id: 'effort', value: 'high' }] }, rejected: 'claudeAgent_example-org' })
    expect(picks).toEqual([{ instanceId: 'opencode', model: 'xiaomi/mimo-v2.6-pro' }])
  })

  it('never lists the rejected instance, and lists nothing when it is the only instance', () => {
    const only: ProviderInstance[] = [{ instanceId: 'claudeAgent_example-org', label: 'Example-org', models: [{ model: SONNET, label: 'Sonnet' }] }]
    expect(fallbackSelections({ providers: only, selection: { instanceId: 'claudeAgent_example-org', model: SONNET }, rejected: 'claudeAgent_example-org' })).toEqual([])
    const picks = fallbackSelections({ providers: PROVIDERS, selection: { instanceId: 'claudeAgent_example-org', model: SONNET }, rejected: 'claudeAgent_example-org', defaults: { instanceId: 'claudeAgent_example-org', model: SONNET } })
    expect(picks.some((p) => p.instanceId === 'claudeAgent_example-org')).toBe(false)
  })

  it('lists each instance and model once', () => {
    const picks = fallbackSelections({ providers: PROVIDERS, selection: { instanceId: 'claudeAgent_example-org', model: SONNET }, rejected: 'claudeAgent_example-org', defaults: { instanceId: 'claudeAgent', model: SONNET } })
    expect(picks.map((p) => `${p.instanceId}:${p.model}`)).toEqual(['claudeAgent:claude-sonnet-5', 'opencode:xiaomi/mimo-v2.6-pro'])
  })

  it('names a remote instance through the instance map', () => {
    const picks = fallbackSelections({ providers: PROVIDERS, selection: { instanceId: 'remote-example-org', model: SONNET }, rejected: 'remote-example-org', instanceMap: { 'claudeAgent_example-org': 'remote-example-org', claudeAgent: 'remote-claude' } })
    expect(picks[0]).toEqual({ instanceId: 'remote-claude', model: SONNET })
    expect(picks.some((p) => p.instanceId === 'remote-example-org')).toBe(false)
  })

  it('keeps the reasoning level where the instance lists it, and drops it where it does not', () => {
    const levels = { optionId: 'effort', levels: [{ id: 'high', label: 'High' }] }
    const providers: ProviderInstance[] = [
      { instanceId: 'claudeAgent_example-org', label: 'Example-org', models: [{ model: OPUS, label: 'Opus', reasoning: levels }] },
      { instanceId: 'claudeAgent', label: 'Claude', models: [{ model: OPUS, label: 'Opus', reasoning: levels }] },
      { instanceId: 'claudeAgent_b', label: 'B', models: [{ model: OPUS, label: 'Opus', reasoning: { optionId: 'effort', levels: [{ id: 'low', label: 'Low' }] } }] },
    ]
    const picks = fallbackSelections({ providers, selection: { instanceId: 'claudeAgent_example-org', model: OPUS, options: [{ id: 'effort', value: 'high' }] }, rejected: 'claudeAgent_example-org' })
    expect(picks.slice(0, 2)).toEqual([
      { instanceId: 'claudeAgent', model: OPUS, options: [{ id: 'effort', value: 'high' }] },
      { instanceId: 'claudeAgent_b', model: OPUS },
    ])
  })
})

describe('retryOnDisabledInstance (#1004)', () => {
  const disabled = (id: string) => new T3Error(`Provider instance "${id}" is disabled for project p.`, { outcome: 'rejected' })

  it('tries the next alternative when one is refused for another reason, and throws the original refusal when none works', async () => {
    const original = disabled('a')
    const calls: string[] = []
    const attempt = async (m: string | undefined): Promise<string> => {
      calls.push(String(m))
      if (m === undefined) throw original
      throw new T3Error('unknown provider instance "b"', { outcome: 'rejected' })
    }
    await expect(retryOnDisabledInstance(attempt, undefined, () => ['b', 'c'])).rejects.toBe(original)
    expect(calls).toEqual(['undefined', 'b', 'c'])
  })

  it('propagates a failure that is not a T3 rejection at once', async () => {
    const unreachable = new T3Error('socket closed', { outcome: 'unreachable' })
    const attempt = async (m: string | undefined): Promise<string> => {
      if (m === undefined) throw disabled('a')
      throw unreachable
    }
    await expect(retryOnDisabledInstance(attempt, undefined, () => ['b', 'c'])).rejects.toBe(unreachable)
  })
})
