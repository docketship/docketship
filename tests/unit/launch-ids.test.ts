import { describe, expect, it } from 'vitest'
import { isLaunchThreadId, subjectOf, threadIdFor } from '../../src/launch/ids.js'

const UUID = '11111111-2222-4333-8444-555555555555'

describe('dk. thread ids (reqts/row-lifecycle.md §3.4)', () => {
  it('builds dk.<base64url subject>.<uuid> and reads the subject back', () => {
    const id = threadIdFor('story:example-owner/docketship#311', UUID)
    expect(id).toMatch(/^dk\.[A-Za-z0-9_-]+\.[0-9a-f-]{36}$/)
    expect(subjectOf(id)).toBe('story:example-owner/docketship#311')
  })

  it('uses only URL-safe characters, so the id survives a t3code:// link and location.hash', () => {
    const id = threadIdFor('pr:owner/repo#12?x=a b+c/é', UUID)
    expect(id).toBe(encodeURIComponent(id))
    expect(subjectOf(id)).toBe('pr:owner/repo#12?x=a b+c/é')
  })

  it('answers null for a thread id docketship did not assign', () => {
    expect(subjectOf(UUID)).toBeNull()
    expect(subjectOf('dk.not-a-uuid')).toBeNull()
    expect(subjectOf('dk..' + UUID)).toBeNull()
    expect(isLaunchThreadId(UUID)).toBe(false)
  })

  it('recognises a dk. id', () => {
    expect(isLaunchThreadId(threadIdFor('story:a#1', UUID))).toBe(true)
  })
})
