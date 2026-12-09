// docketship#4103: the kept attempt's PR body says `Closes #N`. An attempt PR says `Refs #N`, so merging an unkept attempt cannot close the story.
import { describe, expect, it } from 'vitest'
import { closingBody } from '../../packages/hub/src/row-keep-attempt.ts'

describe('closingBody', () => {
  it('turns the Refs line into a Closes line and leaves the rest of the body alone', () => {
    expect(closingBody('Attempt 2.\n\nRefs #7\n\n- a change', 7)).toBe('Attempt 2.\n\nCloses #7\n\n- a change')
  })

  it('appends a Closes line when the body names the story with neither keyword', () => {
    expect(closingBody('Attempt 2.', 7)).toBe('Attempt 2.\n\nCloses #7\n')
  })

  it('returns null for a body that already closes the story, so a repeat writes nothing', () => {
    expect(closingBody('Attempt 2.\n\nCloses #7', 7)).toBeNull()
    expect(closingBody('closes #7', 7)).toBeNull()
  })

  it('does not take Refs #70 for Refs #7', () => {
    expect(closingBody('Refs #70', 7)).toBe('Refs #70\n\nCloses #7\n')
  })
})
