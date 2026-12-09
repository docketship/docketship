import { describe, expect, it } from 'vitest'
import { PACKAGE_DEFAULTS, POLICY_KEYS, PolicySchema } from '../../src/policy/keys.js'

describe('PolicySchema sandbox key (docketship#4108)', () => {
  it('accepts container and none', () => {
    expect(PolicySchema.parse({ sandbox: 'container' })).toEqual({ sandbox: 'container' })
    expect(PolicySchema.parse({ sandbox: 'none' })).toEqual({ sandbox: 'none' })
  })

  it('rejects vm and any other value', () => {
    expect(PolicySchema.safeParse({ sandbox: 'vm' }).success).toBe(false)
    expect(PolicySchema.safeParse({ sandbox: true }).success).toBe(false)
  })

  it('defaults to none when neither the default config nor the repo sets it', () => {
    expect(PACKAGE_DEFAULTS.sandbox).toBe('none')
  })

  it('is a listed policy key', () => {
    expect(POLICY_KEYS).toContain('sandbox')
  })
})
