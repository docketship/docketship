import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import { needsCountsOf, needsMatrixOf } from '../../src/core/needs-board.js'
import { ownerQueue, needsYouTotal } from '../../src/core/attention.js'
import { makeRow, needs } from '../helpers/page-row.js'

// reqts/frame-summary-screen.md: the picker's Needs you card as data, over a trimmed snapshot of the live needs-you rows (90 rows; 54 are `fix` rows, which no count or cell includes).
const SNAPSHOT = JSON.parse(readFileSync(new URL('../fixtures/needs-now-trimmed.json', import.meta.url), 'utf8')) as AttentionRow[]
const mine = SNAPSHOT.filter((r) => r.presentation.need !== 'fix')
const newest = Math.max(...SNAPSHOT.map((r) => Date.parse(r.updatedAt ?? r.filedAt ?? '')).filter(Number.isFinite))

describe('needsCountsOf', () => {
  it('counts each kind of need the owner holds and leaves fix rows out', () => {
    const counts = needsCountsOf(SNAPSHOT)
    expect(counts.length).toBeGreaterThan(0)
    for (const c of counts) expect(c.text.startsWith(`${c.n} `)).toBe(true)
    expect(counts.reduce((n, c) => n + c.n, 0)).toBeLessThanOrEqual(mine.length)
    expect(needsCountsOf(SNAPSHOT.filter((r) => r.presentation.need === 'fix'))).toEqual([])
  })

  it('words one item in the singular', () => {
    const one = mine.find((r) => r.presentation.need === 'review')
    expect(one).toBeDefined()
    expect(needsCountsOf(one === undefined ? [] : [one])).toEqual([{ need: 'review', n: 1, text: '1 review' }])
  })
})

// docketship#4298: the counts line drops a row whose need is outside answer, review, approve, close and verify (a merge row), so it summed below `needsYouTotal`.
describe('needsCountsOf sums to needsYouTotal', () => {
  const asNeed = (n: number, need: string) => makeRow({ n, over: { presentation: { ...makeRow({ n }).presentation, need: need as never } } })
  const fixture = [
    makeRow({ n: 1, state: needs('answer') }),
    makeRow({ n: 2, state: needs('review') }),
    makeRow({ n: 3, state: needs('approve') }),
    asNeed(4, 'close'),
    makeRow({ n: 5, state: needs('verify') }),
    asNeed(6, 'merge'),
    asNeed(7, 'fix'),
  ] as unknown as AttentionRow[]

  it('files the merge row under its own kind and sums to needsYouTotal', () => {
    const counts = needsCountsOf(ownerQueue(fixture))
    expect(counts.reduce((n, c) => n + c.n, 0)).toBe(needsYouTotal(fixture))
    expect(needsYouTotal(fixture)).toBe(6)
    expect(counts).toContainEqual({ need: 'other', n: 1, text: '1\u00a0other' })
  })

  it('leaves the other kind out when no row falls under it', () => {
    expect(needsCountsOf(fixture.slice(0, 5)).map((c) => c.need)).toEqual(['answer', 'review', 'approve', 'check'])
  })
})

describe('needsMatrixOf', () => {
  it('is null when nothing waits on the owner', () => {
    expect(needsMatrixOf([], {}, newest)).toBeNull()
    expect(needsMatrixOf(SNAPSHOT.filter((r) => r.presentation.need === 'fix'), {}, newest)).toBeNull()
  })

  it('files every owner row in one of five rows, in review order, and never counts a cell above its row', () => {
    const matrix = needsMatrixOf(SNAPSHOT, {}, newest)
    expect(matrix).not.toBeNull()
    if (matrix === null) return
    expect(matrix.ages).toEqual(['< 1 d', '1–2 d', '2–7 d', '> 7 d'])
    expect(matrix.rows.map((r) => r.name)).toEqual(['Do now', 'Quick', 'Deep', 'Hands-on', 'not yours'])
    expect(matrix.rows.reduce((n, r) => n + r.total, 0)).toBe(mine.length)
    for (const row of matrix.rows) {
      expect(row.cells).toHaveLength(4)
      expect(row.cells.reduce((n, c) => n + c.n, 0)).toBeLessThanOrEqual(row.total)
      for (const cell of row.cells) expect(cell.tone === 'zero').toBe(cell.n === 0)
    }
  })
})
