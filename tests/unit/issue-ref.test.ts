// docketship#1536: findIssueUrl is the one scan for an issue URL inside `gh` output.
import { describe, expect, it } from 'vitest'
import { findIssueUrl } from '../../src/github-writes/issue-ref.js'

describe('findIssueUrl', () => {
  it('returns the issue URL a gh command printed, with the surrounding text dropped', () => {
    expect(findIssueUrl('https://github.com/o/r/issues/42\n')).toBe('https://github.com/o/r/issues/42')
    expect(findIssueUrl('Creating issue in o/r\n\nhttp://ghe.example/o/r/issues/7 done')).toBe('http://ghe.example/o/r/issues/7')
  })

  it('returns null when the text holds no issue URL', () => {
    expect(findIssueUrl('')).toBeNull()
    expect(findIssueUrl('https://github.com/o/r/pull/9')).toBeNull()
  })
})
