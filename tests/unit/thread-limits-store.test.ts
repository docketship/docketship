import { describe, expect, it } from 'vitest'
import { ThreadLimitsSchema } from '../../src/limits/store.js'

describe('ThreadLimitsSchema (#840)', () => {
  it('takes autostartsPerHour 0, refuses maxThreads 0, a fractional count and a non-http peerUrl', () => {
    expect(ThreadLimitsSchema.safeParse({ machine: { autostartsPerHour: 0 } }).success).toBe(true)
    expect(ThreadLimitsSchema.safeParse({ total: { maxThreads: 0 } }).success).toBe(false)
    expect(ThreadLimitsSchema.safeParse({ total: { maxThreads: 2.5 } }).success).toBe(false)
    expect(ThreadLimitsSchema.safeParse({ peerUrl: 'ftp://x.example' }).success).toBe(false)
    expect(ThreadLimitsSchema.safeParse({ peerUrl: 'not a url' }).success).toBe(false)
    expect(ThreadLimitsSchema.safeParse({ peerUrl: 'https://beta.example:8974' }).success).toBe(true)
  })
})
