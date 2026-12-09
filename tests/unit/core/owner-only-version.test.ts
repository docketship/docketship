// reqts/owner-only-rule-version.md: the version of the owner-only rules, a short hash of the sorted list and the rule text. Pure.
import { describe, expect, it } from 'vitest'
import { OWNER_ONLY_DEFAULT, ownerOnlyVersion } from '../../../src/core/answer-pass.ts'

const TEXT = 'Owner-only means a question only the owner settles.'

describe('ownerOnlyVersion', () => {
  it('returns the same version for the same list and text', () => {
    expect(ownerOnlyVersion(OWNER_ONLY_DEFAULT, TEXT)).toBe(ownerOnlyVersion([...OWNER_ONLY_DEFAULT], TEXT))
    expect(ownerOnlyVersion(OWNER_ONLY_DEFAULT, TEXT)).toMatch(/^[0-9a-z]+$/)
  })

  it('ignores the order of the list', () => {
    expect(ownerOnlyVersion(['spend', 'secret'], TEXT)).toBe(ownerOnlyVersion(['secret', 'spend'], TEXT))
  })

  it('changes when an entry is added, removed or renamed', () => {
    const base = ownerOnlyVersion(['spend', 'secret'], TEXT)
    expect(ownerOnlyVersion(['spend', 'secret', 'partner'], TEXT)).not.toBe(base)
    expect(ownerOnlyVersion(['spend'], TEXT)).not.toBe(base)
    expect(ownerOnlyVersion(['spend', 'secrets'], TEXT)).not.toBe(base)
  })

  it('changes when the rule text changes', () => {
    expect(ownerOnlyVersion(['spend'], `${TEXT} Executive calls too.`)).not.toBe(ownerOnlyVersion(['spend'], TEXT))
  })
})
