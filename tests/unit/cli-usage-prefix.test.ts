import { describe, expect, it } from 'vitest'
import { helpText } from '../../src/cli/commands.js'

describe('top-level usage line (#2221)', () => {
  it('starts with "usage: " and a command word, with a space after the colon (#3307: the first row is no longer init)', () => {
    expect(helpText()).toMatch(/^usage: [a-z]/)
  })
})
