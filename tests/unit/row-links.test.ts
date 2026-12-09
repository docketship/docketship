// docketship#2273: the page opens the PR, blocker and issue of a row itself (`linkFor`), so the bridge's `open-pr`, `open-blocker` and `open-issue` answers
// ({ href } or a 409) have no hub verb. These cases hold the links those answers carried.
import { describe, expect, it } from 'vitest'
import { linkFor } from '../../src/page/action-outcome.js'
import { prLinkOf } from '../../src/page/row-format.js'
import type { Facts } from '../../src/core/model.js'
import { makeRow } from '../helpers/page-row.js'

const idle = (facts: Facts) => ({ kind: 'idle' as const, facts, t3: 'ok' as const })

describe('linkFor open-pr', () => {
  it('a story in review links the first of its PRs', () => {
    const prs = [{ repo: 'o/r', number: 91, url: 'https://github.com/o/r/pull/91' }, { repo: 'o/r', number: 92, url: 'https://github.com/o/r/pull/92' }]
    expect(linkFor(makeRow({ state: idle({ kind: 'in-review', prs }) }), 'open-pr')).toBe('https://github.com/o/r/pull/91')
  })

  it('a PR row links itself', () => {
    expect(linkFor(makeRow({ kind: 'pr', n: 7, state: idle({ kind: 'draft' }), over: { url: 'https://github.com/o/r/pull/7' } }), 'open-pr')).toBe('https://github.com/o/r/pull/7')
  })

  it('a ready story has no PR to open', () => {
    expect(linkFor(makeRow(), 'open-pr')).toBeNull()
  })
})

// docketship#2469: a held-external story and a waiting-on-PR story list Open PR as the primary button, so `prLinkOf` has to return the PR they wait on.
describe('prLinkOf for a held-external story', () => {
  const held = (prs?: { repo: string; number: number; url: string }[]) =>
    makeRow({ state: idle({ kind: 'held', why: { code: 'external', text: 'waiting on the vendor', ...(prs === undefined ? {} : { prs }) } }) })

  it('links the first closing PR', () => {
    const prs = [{ repo: 'o/r', number: 41, url: 'https://github.com/o/r/pull/41' }, { repo: 'o/r', number: 42, url: 'https://github.com/o/r/pull/42' }]
    expect(prLinkOf(held(prs))).toEqual({ number: 41, url: 'https://github.com/o/r/pull/41' })
    expect(linkFor(held(prs), 'open-pr')).toBe('https://github.com/o/r/pull/41')
  })

  it('links nothing when no closing PR is listed', () => {
    expect(prLinkOf(held())).toBeNull()
    expect(prLinkOf(held([]))).toBeNull()
  })
})

describe('prLinkOf for a story waiting on a PR', () => {
  const waiting = (pr: { repo: string; number: number; url: string }) =>
    makeRow({
      state: {
        kind: 'busy',
        work: { kind: 'ended', thread: { id: 't1' }, ending: { kind: 'waiting-on', pr, text: `#${pr.number}`, wait: { kind: 'checks', pr } }, draining: false },
        facts: { kind: 'ready' },
        t3: 'ok',
      } as never,
    })

  it('links the PR url the ending names', () => {
    const row = waiting({ repo: 'a/b', number: 5, url: 'https://github.com/a/b/pull/5' })
    expect(prLinkOf(row)).toEqual({ number: 5, url: 'https://github.com/a/b/pull/5' })
  })

  it('builds the url from the row repo when the ending names only #N', () => {
    expect(prLinkOf(waiting({ repo: '', number: 6, url: '' }))).toEqual({ number: 6, url: 'https://github.com/o/r/pull/6' })
  })
})

describe('linkFor open-blocker', () => {
  it('links the first blocking issue, in its own repo', () => {
    const row = makeRow({ state: idle({ kind: 'blocked', refs: ['acme/widgets#4', 'other/repo#7'] }) })
    expect(linkFor(row, 'open-blocker')).toBe('https://github.com/acme/widgets/issues/4')
  })

  it('a blocked row that names no blocker has no link', () => {
    expect(linkFor(makeRow({ state: idle({ kind: 'blocked', refs: [] }) }), 'open-blocker')).toBeNull()
  })
})

describe('linkFor open-issue', () => {
  it('a story links its own issue', () => {
    expect(linkFor(makeRow({ n: 5 }), 'open-issue')).toBe('https://github.com/o/r/issues/5')
  })

  it('a story whose row has no issue url has no link', () => {
    expect(linkFor(makeRow({ over: { url: '' } }), 'open-issue')).toBeNull()
  })

  it('a PR row links the first issue it closes', () => {
    expect(linkFor(makeRow({ kind: 'pr', n: 9, over: { closes: ['o/r#3', 'o/r#4'] } }), 'open-issue')).toBe('https://github.com/o/r/issues/3')
  })

  it('a PR row that closes nothing has no link', () => {
    expect(linkFor(makeRow({ kind: 'pr', n: 9, over: { closes: [] } }), 'open-issue')).toBeNull()
  })
})
