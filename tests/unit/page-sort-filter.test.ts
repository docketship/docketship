// PICKER-49 (#463): click-to-sort on the id, state and age column headers, and a text filter next to the project selector.
// #2251: these ran as jsdom tests that clicked the headers and typed in the box. The reducers behind them (`toggleSortKey`, `setFilterText`)
// return the display order as `view.rows`, so the same assertions run here without a DOM. The shortcut-while-typing case needs real key
// events and stays in page-sort-filter-keys.test.tsx.
import { describe, expect, it } from 'vitest'
import {
  createPickerState,
  setFilterText,
  setGroupByValue,
  toggleExpand,
  toggleSortKey,
  type PickerStateDeps,
  type PickerView,
} from '../../src/page/page-state.js'
import type { SortKey } from '../../src/page/rows-model.js'
import type { PageRow } from '../../src/core/page-rows-types.js'
import { makeHealth, makeRow, waiting, working } from '../helpers/page-row.js'
import { memoryStorage } from '../helpers/memory-storage.js'

const deps = (): PickerStateDeps => ({ storage: memoryStorage(), selectionStorage: memoryStorage(), now: () => '2026-09-24T12:00:00.000Z' })

/** A ready story: issue `n`, filed at `filedAt`. */
const row = (n: number, title: string, filedAt: string | null, over: Partial<PageRow> = {}): PageRow => makeRow({ n, over: { title, filedAt, ...over } })

const open = (rows: PageRow[]): PickerView => createPickerState({ rows, health: makeHealth() }, deps())
const titles = (view: PickerView): string[] => view.rows.map((r) => r.title)
const click = (view: PickerView, key: SortKey): PickerView => toggleSortKey(view, key, deps())
const type = (view: PickerView, text: string): PickerView => setFilterText(view, text, deps())

describe('column header sort (PICKER-49)', () => {
  // Default order is oldest-filed first: nine, ten, two. The issue numbers are 9, 10 and 2, so the id column's natural order is two (#2), nine (#9), ten (#10).
  const idRows = () => [row(10, 'ten', '2026-09-21T00:00:00.000Z'), row(2, 'two', '2026-09-22T00:00:00.000Z'), row(9, 'nine', '2026-09-20T00:00:00.000Z')]

  it('sorts by issue number ascending on the first id click, descending on the second, and back to default on the third', () => {
    let view = open(idRows())
    expect(titles(view)).toEqual(['nine', 'ten', 'two'])
    view = click(view, 'id')
    expect(titles(view)).toEqual(['two', 'nine', 'ten'])
    expect(view.sort).toEqual({ key: 'id', dir: 'asc' })
    view = click(view, 'id')
    expect(titles(view)).toEqual(['ten', 'nine', 'two'])
    expect(view.sort).toEqual({ key: 'id', dir: 'desc' })
    view = click(view, 'id')
    expect(titles(view)).toEqual(['nine', 'ten', 'two'])
    expect(view.sort).toBeNull()
  })

  it('sorts by age: ascending puts the youngest row first, descending the oldest, a row with no age counts as the youngest', () => {
    let view = open([row(1, 'old', '2026-09-20T12:00:00.000Z'), row(2, 'new', '2026-09-24T11:00:00.000Z'), row(3, 'mid', '2026-09-23T12:00:00.000Z'), row(4, 'none', null)])
    view = click(view, 'age')
    expect(titles(view)).toEqual(['none', 'new', 'mid', 'old'])
    view = click(view, 'age')
    expect(titles(view)).toEqual(['old', 'mid', 'new', 'none'])
  })

  it('sorts by state word: ascending is Blocked before Deferred, descending the reverse', () => {
    const deferred: PageRow['state'] = { kind: 'idle', facts: { kind: 'deferred', until: '2026-10-12' }, t3: 'ok' }
    let view = open([makeRow({ n: 1, state: deferred, over: { title: 'd1' } }), makeRow({ n: 2, state: waiting, over: { title: 'b1' } }), makeRow({ n: 3, state: deferred, over: { title: 'd2' } })])
    view = click(view, 'state')
    expect(titles(view)[0]).toBe('b1')
    view = click(view, 'state')
    expect(titles(view).at(-1)).toBe('b1')
  })

  it('switching to another column starts that column ascending', () => {
    let view = open(idRows())
    view = click(click(view, 'id'), 'id')
    view = click(view, 'age')
    expect(view.sort).toEqual({ key: 'age', dir: 'asc' })
    expect(view.rows).toHaveLength(3)
  })

  it('sorts inside each section and keeps the section order', () => {
    let view = open([
      row(2, 'r-b', '2026-09-20T00:00:00.000Z'),
      row(1, 'r-a', '2026-09-20T00:00:00.000Z'),
      makeRow({ n: 4, state: working, over: { title: 'run-b', filedAt: '2026-09-20T00:00:00.000Z' } }),
      makeRow({ n: 3, state: working, over: { title: 'run-a', filedAt: '2026-09-20T00:00:00.000Z' } }),
    ])
    view = click(click(view, 'id'), 'id')
    expect(titles(view)).toEqual(['r-b', 'r-a', 'run-b', 'run-a'])
  })

  it('sorts across a whole epic group in the By epic view, where rows from several sections share one group', () => {
    let view = open([row(1, 'ready-row', '2026-09-20T00:00:00.000Z'), makeRow({ n: 2, state: working, over: { title: 'running-row', filedAt: '2026-09-21T00:00:00.000Z' } })])
    view = setGroupByValue(view, 'epic', deps())
    expect(titles(view)).toEqual(['ready-row', 'running-row'])
    view = click(click(view, 'state'), 'state')
    expect(titles(view)).toEqual(['running-row', 'ready-row'])
  })
})

describe('text filter (PICKER-49)', () => {
  const rows = () => [row(9, 'nine', '2026-09-20T00:00:00.000Z'), row(10, 'ten', '2026-09-21T00:00:00.000Z'), row(2, 'two', '2026-09-22T00:00:00.000Z')]

  it('narrows rows to a fuzzy match on title, and clearing it restores the full list', () => {
    let view = type(open(rows()), 'nn')
    expect(titles(view)).toEqual(['nine'])
    view = type(view, '')
    expect(titles(view)).toEqual(['nine', 'ten', 'two'])
  })

  it('matches on the #N reference as well as the title', () => {
    expect(titles(type(open(rows()), '#10'))).toEqual(['ten'])
  })

  it('matches the title ignoring case', () => {
    expect(titles(type(open(rows()), 'TEN'))).toEqual(['ten'])
  })

  it('shows no rows when nothing matches', () => {
    expect(titles(type(open(rows()), 'zzz'))).toEqual([])
  })

  it('combines with a sort: filtered rows keep the chosen order', () => {
    // `t` is a subsequence of ten and two, not nine
    expect(titles(type(click(open(rows()), 'id'), 't'))).toEqual(['two', 'ten'])
  })

  it('collapses an expanded row the filter hides, so it is not still open when the filter clears', () => {
    const [nine, ten] = rows()
    if (nine === undefined || ten === undefined) throw new Error('rows')
    let view = toggleExpand(open([nine, ten]), nine.key, deps())
    expect(view.expandedKey).toBe(nine.key)
    view = type(view, 'ten')
    expect(view.expandedKey).toBeNull()
    view = type(view, '')
    expect(view.expandedKey).toBeNull()
  })
})
