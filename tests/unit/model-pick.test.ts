// docketship#2292: the provider catalog is read only when an Auto pick needs it, as the bridge's starter read it before the model rule was shared.
import { describe, expect, it, vi } from 'vitest'
import { pickLaunchModel } from '../../src/launch/model-pick.js'

const base = { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' }
const input = (over: Partial<Parameters<typeof pickLaunchModel>[0]>): Parameters<typeof pickLaunchModel>[0] => ({
  base, overrides: {}, policyRead: undefined, modelSelect: undefined, providers: () => [], option: { id: 'acme/app#7', title: 'T', url: 'https://github.com/acme/app/issues/7' }, branchPrefix: 'start', warn: () => undefined, info: () => undefined, ...over,
})

describe('pickLaunchModel reads the provider catalog lazily', () => {
  it('does not read it for a press that is not Auto', async () => {
    const providers = vi.fn(() => [])
    expect((await pickLaunchModel(input({ providers }))).modelSelection).toEqual(base)
    expect(providers).not.toHaveBeenCalled()
  })

  it('reads it once for an Auto pick', async () => {
    const providers = vi.fn(() => [{ instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-opus-5-5', label: 'Opus' }] }])
    const modelSelect = async () => ({ modelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' }, tier: 'deep' as const, kind: 'coding' as const, tierSource: 'rule' as const, lane: 'claude' as const, percents: [], notes: [] })
    const picked = await pickLaunchModel(input({ providers, modelSelect, overrides: { modelMode: 'auto' } }))
    expect(picked.source).toBe('auto')
    expect(providers).toHaveBeenCalledTimes(1)
  })
})
