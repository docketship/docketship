import { describe, expect, it } from 'vitest'
import { addresseeOf, forViewer, isAddressedTo, waitingOnLabel } from '../../../src/core/addressee.js'
import type { IssueFacts, PrSnapshot, Row } from '../../../src/core/model.js'

// TEAM-2 (#43): the addressing rules on single rows. The route-level cases live in tests/integration/needs-you-per-viewer.test.ts.

const annotations = { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }
const row = (kind: Row['kind'], need: NonNullable<Row['presentation']['need']>, over: Partial<Row> = {}): Row => ({
  key: `${kind}:o/r#1`, kind, repo: 'o/r', title: 't', url: 'u',
  state: { kind: 'idle', facts: { kind: 'ready' }, t3: 'ok' },
  presentation: { section: 'needs-you', need, primary: 'open', label: 'L', expect: 'E', actions: [{ op: 'open' }] },
  annotations, hidden: false, ...over,
})
const story = (assignees?: string[]) => ({ assignees }) as IssueFacts
const prFacts = (over: Partial<PrSnapshot>) => over as PrSnapshot

describe('addresseeOf', () => {
  it('addresses an epic that is not in verify to its assignees, and one in verify to a maintainer', () => {
    expect(addresseeOf(row('epic', 'accept'), story(['dana-dev']), undefined)).toEqual({ logins: ['dana-dev'], maintainers: false })
    expect(addresseeOf(row('epic', 'verify'), story(['dana-dev']), undefined)).toEqual({ logins: [], maintainers: true })
  })

  it('treats a story with no assignees field the same as one with an empty list', () => {
    expect(addresseeOf(row('story', 'answer'), story(undefined), undefined)).toEqual({ logins: [], maintainers: true })
  })

  it('addresses a fix to a maintainer when the PR author is unknown', () => {
    expect(addresseeOf(row('pr', 'fix'), undefined, prFacts({ author: null }))).toEqual({ logins: [], maintainers: true })
    expect(addresseeOf(row('pr', 'fix'), undefined, prFacts({}))).toEqual({ logins: [], maintainers: true })
  })

  it('leaves a row outside Needs you, a running thread, and a PR with no snapshot unaddressed', () => {
    expect(addresseeOf(row('story', 'answer', { presentation: { section: 'ready', label: 'L', actions: [] } }), story([]), undefined)).toBeNull()
    expect(addresseeOf(row('story', 'answer', { state: { kind: 'busy', facts: { kind: 'ready' }, work: { kind: 'working', thread: { threadId: 't' }, lastActivityAt: '2026-10-09T00:00:00Z' } } }), story([]), undefined)).toBeNull()
    expect(addresseeOf(row('pr', 'review'), undefined, undefined)).toBeNull()
  })

  it('(#1075) addresses a thread that reported waitsOn <login> to that login, so the row lands in their inbox', () => {
    const reported = row('story', 'answer', {
      state: {
        kind: 'busy',
        facts: { kind: 'ready' },
        work: { kind: 'ended', thread: { threadId: 't' }, ending: { kind: 'waiting-on', pr: null, text: '', wait: { kind: 'person', login: 'kiya-rah' }, source: 'report' }, draining: false },
      },
    })
    expect(addresseeOf(reported, story(['dana-dev']), undefined)).toEqual({ logins: ['kiya-rah'], maintainers: false })
  })
})

describe('isAddressedTo', () => {
  it('matches a login without regard to letter case, and never matches a viewer with no login', () => {
    const addressee = { logins: ['Dana-Dev'], maintainers: false }
    expect(isAddressedTo(addressee, { login: 'dana-dev', role: 'member' })).toBe(true)
    expect(isAddressedTo(addressee, { login: null, role: 'guest' })).toBe(false)
  })

  it('addresses a maintainer-only row to a maintainer and to no member', () => {
    const addressee = { logins: [], maintainers: true }
    expect(isAddressedTo(addressee, { login: 'a', role: 'maintainer' })).toBe(true)
    expect(isAddressedTo(addressee, { login: 'b', role: 'member' })).toBe(false)
  })
})

describe('forViewer', () => {
  it('returns the same row when it is the viewer\'s, and a Waiting row without need, primary or expect when it is not', () => {
    const r = row('env', 'fix')
    const addressee = { logins: ['dana-dev'], maintainers: true }
    expect(forViewer(r, addressee, { login: 'dana-dev', role: 'member' })).toBe(r)
    expect(forViewer(r, null, { login: 'x', role: 'guest' })).toBe(r)
    const moved = forViewer(r, addressee, { login: 'x', role: 'member' })
    expect(moved.presentation).toEqual({ section: 'waiting', label: 'Waiting on dana-dev or a maintainer', actions: [{ op: 'open' }], expect: 'E' })
  })

  it('words the label from the logins then a maintainer', () => {
    expect(waitingOnLabel({ logins: ['a', 'b'], maintainers: false })).toBe('Waiting on a or b')
  })
})
