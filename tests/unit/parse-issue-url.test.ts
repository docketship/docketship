// docketship#1408: parseIssueUrl holds the five issue-URL shapes the callers used to spell inline. Each describe block is one caller's anchoring.
import { describe, expect, it } from 'vitest'
import { ISSUE_URL_SHAPES, parseIssueUrl } from '../../src/github-writes/issue-ref.js'

describe('parseIssueUrl: github-prefix', () => {
  it('reads owner/repo and number from a github.com https url', () => {
    expect(parseIssueUrl('https://github.com/acme/widgets/issues/42', 'github-prefix')).toEqual({ repo: 'acme/widgets', number: 42 })
  })
  it('accepts a tail after the number, because the pattern has no end anchor', () => {
    expect(parseIssueUrl('https://github.com/acme/widgets/issues/42#issuecomment-1', 'github-prefix')).toEqual({ repo: 'acme/widgets', number: 42 })
  })
  it('rejects http, another host and an undefined url', () => {
    expect(parseIssueUrl('http://github.com/acme/widgets/issues/42', 'github-prefix')).toBeNull()
    expect(parseIssueUrl('https://ghe.example.com/acme/widgets/issues/42', 'github-prefix')).toBeNull()
    expect(parseIssueUrl(undefined, 'github-prefix')).toBeNull()
  })
})

describe('parseIssueUrl: any-host-prefix (src/producer/picker/review-actions.ts)', () => {
  it('accepts http and https on any host', () => {
    expect(parseIssueUrl('http://ghe.example.com/acme/widgets/issues/7', 'any-host-prefix')).toEqual({ repo: 'acme/widgets', number: 7 })
    expect(parseIssueUrl('https://github.com/acme/widgets/issues/7', 'any-host-prefix')).toEqual({ repo: 'acme/widgets', number: 7 })
  })
  it('accepts a tail after the number', () => {
    expect(parseIssueUrl('https://github.com/acme/widgets/issues/7/extra', 'any-host-prefix')).toEqual({ repo: 'acme/widgets', number: 7 })
  })
  it('rejects a pull request url', () => {
    expect(parseIssueUrl('https://github.com/acme/widgets/pull/7', 'any-host-prefix')).toBeNull()
  })
})

describe('parseIssueUrl: any-host-exact (src/github-writes/issue-ref.ts)', () => {
  it('accepts http and https on any host, ending at the number', () => {
    expect(parseIssueUrl('http://ghe.example.com/acme/widgets/issues/7', 'any-host-exact')).toEqual({ repo: 'acme/widgets', number: 7 })
  })
  it('rejects a tail after the number', () => {
    expect(parseIssueUrl('https://github.com/acme/widgets/issues/7/extra', 'any-host-exact')).toBeNull()
    expect(parseIssueUrl('https://github.com/acme/widgets/issues/7#c', 'any-host-exact')).toBeNull()
  })
})

describe('parseIssueUrl: github-exact (src/templates/context-bundle.ts)', () => {
  it('accepts a query or fragment tail', () => {
    expect(parseIssueUrl('https://github.com/acme/widgets/issues/7?x=1', 'github-exact')).toEqual({ repo: 'acme/widgets', number: 7 })
    expect(parseIssueUrl('https://github.com/acme/widgets/issues/7#issuecomment-9', 'github-exact')).toEqual({ repo: 'acme/widgets', number: 7 })
  })
  it('rejects a path tail, http, another host and whitespace in the repo', () => {
    expect(parseIssueUrl('https://github.com/acme/widgets/issues/7/extra', 'github-exact')).toBeNull()
    expect(parseIssueUrl('http://github.com/acme/widgets/issues/7', 'github-exact')).toBeNull()
    expect(parseIssueUrl('https://ghe.example.com/acme/widgets/issues/7', 'github-exact')).toBeNull()
    expect(parseIssueUrl('https://github.com/acme/wid gets/issues/7', 'github-exact')).toBeNull()
  })
})

describe('parseIssueUrl: github-in-text (src/hooks/goal-stop-cap.ts, packages/hub/src/github-read/github-source.ts)', () => {
  it('finds the first github.com issue url inside text', () => {
    expect(parseIssueUrl('Per https://github.com/acme/other.repo/issues/7, finish it', 'github-in-text')).toEqual({ repo: 'acme/other.repo', number: 7 })
  })
  it('stops owner and repo at a character outside [\\w.-]', () => {
    expect(parseIssueUrl('see https://github.com/acme/widgets)/issues/7', 'github-in-text')).toBeNull()
  })
  it('matches case-sensitively on the host', () => {
    expect(parseIssueUrl('https://GitHub.com/acme/widgets/issues/7', 'github-in-text')).toBeNull()
  })
})

describe('ISSUE_URL_SHAPES', () => {
  it('names one pattern per shape', () => {
    expect(Object.keys(ISSUE_URL_SHAPES).sort()).toEqual(['any-host-exact', 'any-host-prefix', 'github-exact', 'github-in-text', 'github-prefix'])
  })
})
