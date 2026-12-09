// #3313: the per-account key is a salted hash of the account email, so one account reads the same on every run of an install and no email leaves the agent.
import { describe, expect, it } from 'vitest'
import { accountKeyOf } from '../../src/tokens/account-key.js'

describe('accountKeyOf', () => {
  it('is 16 lower-case hex characters that hold no part of the email', () => {
    const key = accountKeyOf('Someone@Example.com', 'salt-a')
    expect(key).toMatch(/^[0-9a-f]{16}$/)
    expect(key).not.toMatch(/@/)
  })

  it('is the same for the same email and salt, ignoring case and surrounding space', () => {
    expect(accountKeyOf(' Someone@Example.com ', 'salt-a')).toBe(accountKeyOf('someone@example.com', 'salt-a'))
  })

  it('differs for a different salt and for a different email', () => {
    expect(accountKeyOf('someone@example.com', 'salt-b')).not.toBe(accountKeyOf('someone@example.com', 'salt-a'))
    expect(accountKeyOf('other@example.com', 'salt-a')).not.toBe(accountKeyOf('someone@example.com', 'salt-a'))
  })
})
