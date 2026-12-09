import { describe, expect, it } from 'vitest'
import { epicDisplayName } from '../../../src/core/epic-name.js'

describe('epicDisplayName', () => {
  it('upper-cases the first letter of a title with no colon', () => {
    expect(epicDisplayName('EPIC: make the picker faster')).toEqual({ name: 'Make the picker faster', outcome: null })
  })
  it('splits `Short name: outcome` when the name is 1 to 6 words with no period', () => {
    expect(epicDisplayName('epic: Picker home: one band per epic')).toEqual({ name: 'Picker home', outcome: 'one band per epic' })
  })
  it('does not split when the text before the colon runs past 6 words', () => {
    expect(epicDisplayName('EPIC: one two three four five six seven: outcome')).toEqual({ name: 'One two three four five six seven: outcome', outcome: null })
  })
  it('does not split when the text before the colon holds a period', () => {
    expect(epicDisplayName('Fix v1.2 bug: outcome')).toEqual({ name: 'Fix v1.2 bug: outcome', outcome: null })
  })
})
