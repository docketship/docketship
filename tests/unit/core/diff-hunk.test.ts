// docketship#4104: the excerpt of a unified-diff patch that ends at a commented line, and the message a line comment sends.
import { describe, expect, it } from 'vitest'
import { hunkExcerpt, lineCommentMessage } from '../../../src/core/diff-hunk.js'

const PATCH = ['@@ -10,5 +10,6 @@ f', ' a', '-old', '+new1', '+new2', ' b', ' c', '@@ -50,2 +51,2 @@ g', ' x', '-y', '+z'].join('\n')

describe('hunkExcerpt', () => {
  it('ends at the commented new-file line and holds at most 5 lines', () => {
    expect(hunkExcerpt(PATCH, 12, 'RIGHT')).toEqual([' a', '-old', '+new1', '+new2'])
    expect(hunkExcerpt(PATCH, 13, 'RIGHT', 2)).toEqual(['+new2', ' b'])
    expect(hunkExcerpt(PATCH, 15, 'RIGHT').length).toBeLessThanOrEqual(5)
  })

  it('counts old-file lines on the LEFT side, skipping added lines', () => {
    expect(hunkExcerpt(PATCH, 11, 'LEFT')).toEqual([' a', '-old'])
    expect(hunkExcerpt(PATCH, 12, 'LEFT')).toEqual([' a', '-old', '+new1', '+new2', ' b'])
  })

  it('restarts the count at each hunk header and never crosses into the previous hunk', () => {
    expect(hunkExcerpt(PATCH, 52, 'RIGHT')).toEqual([' x', '-y', '+z'])
  })

  it('answers an empty list for a line the patch does not hold', () => {
    expect(hunkExcerpt(PATCH, 999, 'RIGHT')).toEqual([])
    expect(hunkExcerpt('', 1, 'RIGHT')).toEqual([])
  })
})

describe('lineCommentMessage', () => {
  const input = { path: 'a.ts', line: 42, side: 'RIGHT' as const, text: '  rename this ' }
  it('starts with path:line, puts the excerpt in a diff block and ends with the trimmed text', () => {
    expect(lineCommentMessage(input, ['+x'])).toBe('a.ts:42 (RIGHT)\n\n```diff\n+x\n```\n\nrename this')
  })
  it('leaves the block out when there is no excerpt', () => {
    expect(lineCommentMessage(input, [])).toBe('a.ts:42 (RIGHT)\n\nrename this')
  })
})
