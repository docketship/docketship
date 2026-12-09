import { describe, expect, it } from 'vitest'
import { gitBuildId, gitTagVersion } from '../../src/build-id.js'

describe('gitBuildId (LIVE-RELOAD #79)', () => {
  it('returns the short commit SHA the git command prints, trimmed', () => {
    expect(gitBuildId(() => 'abc1234\n')).toBe('abc1234')
  })

  it('differs when the commit differs', () => {
    expect(gitBuildId(() => 'abc1234\n')).not.toBe(gitBuildId(() => 'def5678\n'))
  })

  it('falls back to dev when git throws', () => {
    expect(gitBuildId(() => { throw new Error('not a git repository') })).toBe('dev')
  })

  it('falls back to dev when git prints nothing', () => {
    expect(gitBuildId(() => '  \n')).toBe('dev')
  })
})

describe('gitTagVersion', () => {
  it('is the tag itself when the commit is that tag', () => {
    expect(gitTagVersion(() => 'v0.6.1-0-gabc1234\n')).toBe('v0.6.1')
  })

  it('names the tag it sits on plus the commits since, never the tag alone', () => {
    expect(gitTagVersion(() => 'v0.6.1-12-gabc1234\n')).toBe('v0.6.1+12')
  })

  it('falls back to dev when git throws, as in a checkout without tags', () => {
    expect(gitTagVersion(() => { throw new Error('No names found, cannot describe anything.') })).toBe('dev')
  })

  it('falls back to dev when git prints nothing', () => {
    expect(gitTagVersion(() => '  \n')).toBe('dev')
  })

  it('passes through a description it cannot parse rather than guessing a version', () => {
    expect(gitTagVersion(() => 'abc1234')).toBe('abc1234')
  })
})
