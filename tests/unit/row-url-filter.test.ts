import { describe, expect, it } from 'vitest'
import { parseRowUrlFilter, rowMatchesUrlFilter } from '../../src/page/row-url-filter.js'
import { makeRow, needs } from '../helpers/page-row.js'

// docketship#3075: `/rows?need=...&repo=...` narrows the All rows table; the home's counts link to those URLs.
describe('parseRowUrlFilter', () => {
  it('reads nothing from a query with no need and no repo', () => {
    expect(parseRowUrlFilter('')).toBeNull()
    expect(parseRowUrlFilter('?other=1')).toBeNull()
  })

  it('reads need and repo', () => {
    expect(parseRowUrlFilter('?repo=Example-Org/example-app&need=answer')).toEqual({ need: 'answer', repo: 'Example-Org/example-app' })
  })

  it('ignores a need that names no kind, and keeps the repo', () => {
    expect(parseRowUrlFilter('?need=bogus')).toBeNull()
    expect(parseRowUrlFilter('?need=bogus&repo=o/r')).toEqual({ repo: 'o/r' })
  })

  it.each(['constructor', '__proto__'])('ignores need=%s, a key every object inherits', (need) => {
    expect(parseRowUrlFilter(`?need=${need}`)).toBeNull()
    expect(parseRowUrlFilter(`?need=${need}&repo=o/r`)).toEqual({ repo: 'o/r' })
  })
})

describe('rowMatchesUrlFilter', () => {
  const answer = makeRow({ n: 1, state: needs('answer') })
  const review = makeRow({ n: 2, state: needs('review') })
  const approve = makeRow({ n: 3, state: needs('approve') })
  const verify = makeRow({ n: 4, state: needs('verify') })
  const ready = makeRow({ n: 5 })
  const rows = [answer, review, approve, verify, ready]
  const titles = (filter: Parameters<typeof rowMatchesUrlFilter>[1]): string[] => rows.filter((r) => rowMatchesUrlFilter(r, filter)).map((r) => r.title)

  it.each([
    ['answer', ['Row 1']],
    ['review', ['Row 2']],
    ['approve', ['Row 3']],
    ['check', ['Row 4']],
  ] as const)('need=%s keeps %j', (need, expected) => {
    expect(titles({ need })).toEqual(expected)
  })

  it('need=check keeps a close row as well as a verify row', () => {
    const close = makeRow({ n: 6, over: { presentation: { ...ready.presentation, need: 'close' } } })
    expect(rowMatchesUrlFilter(close, { need: 'check' })).toBe(true)
  })

  // docketship#4298: the counts line's `other` kind links here and opens the rows it counts.
  it('need=other keeps a merge row and leaves the four kinds, fix rows and rows with no need out', () => {
    const merge = makeRow({ n: 8, over: { presentation: { ...ready.presentation, need: 'merge' } } })
    const fix = makeRow({ n: 9, over: { presentation: { ...ready.presentation, need: 'fix' } } })
    expect(parseRowUrlFilter('?need=other')).toEqual({ need: 'other' })
    expect(rowMatchesUrlFilter(merge, { need: 'other' })).toBe(true)
    expect([...rows, fix].filter((r) => rowMatchesUrlFilter(r, { need: 'other' }))).toEqual([])
  })

  it('repo keeps the rows of that repo, ignoring case', () => {
    const other = makeRow({ n: 7, state: needs('answer'), over: { repo: 'Example-Org/example-app' } })
    expect(rowMatchesUrlFilter(other, { repo: 'example-org/EXAMPLE-APP', need: 'answer' })).toBe(true)
    expect(rowMatchesUrlFilter(answer, { repo: 'Example-Org/example-app', need: 'answer' })).toBe(false)
  })
})
