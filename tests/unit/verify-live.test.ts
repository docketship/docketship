import { describe, expect, it } from 'vitest'
import { pageHtml } from '../../src/page/html.js'
import { liveBuildMatches } from '../../src/cli/commands/verify-live.js'

const SHA = '687d1774c0ffee1234567890abcdef1234567890'

describe('liveBuildMatches', () => {
  it('is ok when the page badge carries the merge sha shortened to the badge length', () => {
    expect(liveBuildMatches(SHA, pageHtml(null, null, '687d177'))).toEqual({ ok: true, live: '687d177', expected: '687d177' })
  })

  it('shortens to whatever length the badge uses', () => {
    expect(liveBuildMatches(SHA, '<span id="picker-source" data-build-id="687d1774c">').ok).toBe(true)
  })

  it('is ok when a short sha is a prefix of a longer badge', () => {
    expect(liveBuildMatches('687d177', '<span id="picker-source" data-build-id="687d1774c">').ok).toBe(true)
  })

  it('fails naming both ids when the badge carries another build', () => {
    const result = liveBuildMatches(SHA, pageHtml(null, null, 'a317ee2'))
    expect(result.ok).toBe(false)
    expect(result.live).toBe('a317ee2')
    expect(result.expected).toBe('687d177')
    if (!result.ok) expect(result.reason).toContain('a317ee2')
    if (!result.ok) expect(result.reason).toContain('687d177')
  })

  it('fails when the bridge was built outside git and stamped dev', () => {
    const result = liveBuildMatches(SHA, pageHtml(null, null, 'dev'))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('dev')
  })

  it('fails when the page has no data-build-id', () => {
    const result = liveBuildMatches(SHA, '<!doctype html><title>something else on 8974</title>')
    expect(result).toEqual({ ok: false, live: null, expected: '687d177', reason: expect.stringContaining('no data-build-id') })
  })
})
