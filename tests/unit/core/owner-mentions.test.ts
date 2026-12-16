// REGEX-247: `mentionsOf` finds where a text names the owner; `ownerNameList` builds the names it looks for.
import { describe, expect, it } from 'vitest'
import { mentionsOf, ownerNameList, usableLogin } from '../../../src/core/owner-mentions.js'

describe('ownerNameList', () => {
  it('lists "the owner", the full name and its first word, longest first', () => {
    expect(ownerNameList(['Alex Rivera'])).toEqual(['Alex Rivera', 'the owner', 'Alex'])
  })

  it('skips a first word under three characters and the default owner name', () => {
    expect(ownerNameList(['Al Rivera', 'the owner'])).toEqual(['the owner', 'Al Rivera'])
  })
})

describe('usableLogin', () => {
  it('drops the placeholder login of the default owner', () => {
    expect(usableLogin('owner')).toBeUndefined()
    expect(usableLogin('arivera')).toBe('arivera')
  })
})

describe('mentionsOf', () => {
  const names = ownerNameList(['Alex Rivera'])

  it('finds a name in any case at word boundaries, left to right', () => {
    expect(mentionsOf('The Owner asks. Alex Rivera answers; ALEX waits.', names).map((m) => m.found)).toEqual(['The Owner', 'Alex Rivera', 'ALEX'])
  })

  it('skips a name inside a longer word, before -word, and a lowercase match of a capitalized name', () => {
    expect(mentionsOf('Alexander runs the owner-only step; grant is a verb.', ['Alex', 'the owner', 'Grant'])).toEqual([])
  })

  it('matches the login with or without a leading @', () => {
    expect(mentionsOf('@arivera and arivera, not xarivera.', [], 'arivera').map((m) => m.found)).toEqual(['@arivera', 'arivera'])
  })

  it('keeps the longer name when two overlap', () => {
    expect(mentionsOf('Alex Rivera merges.', ['Alex', 'Alex Rivera'])).toHaveLength(1)
  })
})
