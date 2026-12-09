// #3448: one OpenRouter account per key, keyed by a salted hash of the key's identity: a key two machines read is one row, a second key is a second row.
import { describe, expect, it } from 'vitest'
import { createOpenRouterUsageProvider, type OpenRouterKeyReading } from '../../src/usage/openrouter-provider.js'

const reading = (keyId: string, spendUsd = 10): OpenRouterKeyReading => ({ keyId, spendUsd, remainingUsd: 40, resetsAt: '2026-11-16T00:00:00.000Z' })
const provider = (keys: () => Promise<readonly OpenRouterKeyReading[]>, aliases?: Record<string, string>) =>
  createOpenRouterUsageProvider({ keys, salt: async () => 'hub-salt', ...(aliases === undefined ? {} : { aliases }) })

describe('createOpenRouterUsageProvider', () => {
  it('turns a key into one openrouter account with a week-allowance window and the spend, keyed by a hash that holds no part of the key identity', async () => {
    const [account] = await provider(async () => [reading('sk-or-v1-abc...xyz|ws-1')]).sample()
    expect(account).toMatchObject({ kind: 'openrouter', label: 'OpenRouter account 1', spendUsd: 10, remainingUsd: 40, windows: [{ name: 'week-allowance', usedPct: 20, resetAt: '2026-11-16T00:00:00.000Z' }] })
    expect(account?.key).toMatch(/^[0-9a-f]{16}$/)
    expect(JSON.stringify(account)).not.toContain('sk-or')
  })

  it('gives one account for a key read twice and two accounts for two keys', async () => {
    expect(await provider(async () => [reading('k1'), reading('k1', 12)]).sample()).toHaveLength(1)
    const two = await provider(async () => [reading('k1'), reading('k2')]).sample()
    expect(two).toHaveLength(2)
    expect(two.map((a) => a.label)).toEqual(['OpenRouter account 1', 'OpenRouter account 2'])
  })

  it('takes the alias for a key when the config names one', async () => {
    const [first] = await provider(async () => [reading('k1')]).sample()
    const [aliased] = await provider(async () => [reading('k1')], { [first?.key ?? '']: 'Team OpenRouter' }).sample()
    expect(aliased?.label).toBe('Team OpenRouter')
  })

  it('returns no account, and logs, when the key cannot be read', async () => {
    const lines: string[] = []
    const none = await createOpenRouterUsageProvider({ keys: async () => { throw new Error('openrouter /key answered 401') }, salt: async () => 's', log: (l) => lines.push(l) }).sample()
    expect(none).toEqual([])
    expect(lines[0]).toContain('401')
  })
})
