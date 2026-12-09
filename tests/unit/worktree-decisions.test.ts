import { describe, expect, it } from 'vitest'
import { chooseBaseRef, configuredBaseRef, configuredCandidateRef } from '../../src/launch/worktree.js'

describe('chooseBaseRef', () => {
  const none = { originDevelop: false, localDevelop: false, originHead: null }

  it('prefers origin/develop over every other probe', () => {
    expect(chooseBaseRef({ originDevelop: true, localDevelop: true, originHead: 'refs/remotes/origin/main' })).toBe('refs/remotes/origin/develop')
  })

  it('takes the local develop branch when origin/develop is missing', () => {
    expect(chooseBaseRef({ ...none, localDevelop: true, originHead: 'refs/remotes/origin/main' })).toBe('refs/heads/develop')
  })

  it('takes the origin HEAD ref when no develop branch exists', () => {
    expect(chooseBaseRef({ ...none, originHead: 'refs/remotes/origin/main' })).toBe('refs/remotes/origin/main')
  })

  it('returns null when no probe matched, so the caller uses the current branch', () => {
    expect(chooseBaseRef(none)).toBeNull()
  })
})

describe('configuredBaseRef', () => {
  it('maps a short name to the local branch ref when that ref exists', () => {
    expect(configuredCandidateRef('develop')).toBe('refs/heads/develop')
    expect(configuredBaseRef('develop', true)).toBe('refs/heads/develop')
  })

  it('maps origin/<name> to the remote-tracking ref when that ref exists', () => {
    expect(configuredCandidateRef('origin/develop')).toBe('refs/remotes/origin/develop')
    expect(configuredBaseRef('origin/develop', true)).toBe('refs/remotes/origin/develop')
  })

  it('returns the configured value unchanged when the candidate ref is missing', () => {
    expect(configuredBaseRef('develop', false)).toBe('develop')
    expect(configuredBaseRef('origin/develop', false)).toBe('origin/develop')
    expect(configuredBaseRef('0123abc', false)).toBe('0123abc')
  })
})

