import { describe, expect, it } from 'vitest'
import { COLUMN_ORDER_KEY, isDefaultOrder, loadColumnOrder, normalizeOrder, saveColumnOrder } from '../../src/page/column-order.js'
import { COLUMNS, layouts } from '../../src/page/layout.js'
import { groupedWideTemplate, layoutCss } from '../../src/page/layout-css.js'

const REORDERED = ['dot', 'id', 'notes', 'title', 'signal', 'state', 'age', 'action', 'menu'] as const

function memory(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) }
}

describe('normalizeOrder', () => {
  it('keeps dot first and menu last for any input', () => {
    expect(normalizeOrder(['menu', 'notes', 'dot', 'title'])).toEqual(['dot', 'notes', 'title', 'id', 'signal', 'state', 'age', 'action', 'menu'])
  })

  it('drops an unknown column and a repeated one, and fills each missing column in default position order', () => {
    expect(normalizeOrder(['bogus', 'notes', 'notes', 'id'])).toEqual(['dot', 'notes', 'id', 'title', 'signal', 'state', 'age', 'action', 'menu'])
  })

  it('returns the default order for a value that is not a list', () => {
    expect(normalizeOrder('nope')).toEqual([...COLUMNS])
    expect(normalizeOrder(null)).toEqual([...COLUMNS])
  })
})

describe('saved column order', () => {
  it('round-trips through storage and treats a blank value as the default', () => {
    const storage = memory()
    saveColumnOrder(storage, REORDERED)
    expect(storage.getItem(COLUMN_ORDER_KEY)).toBe(JSON.stringify(REORDERED))
    expect(loadColumnOrder(storage)).toEqual([...REORDERED])
    saveColumnOrder(storage, COLUMNS)
    expect(storage.getItem(COLUMN_ORDER_KEY)).toBe('')
    expect(loadColumnOrder(storage)).toEqual([...COLUMNS])
    expect(isDefaultOrder(loadColumnOrder(storage))).toBe(true)
  })

  it('falls back to the default for each missing column without a crash', () => {
    expect(loadColumnOrder(memory({ [COLUMN_ORDER_KEY]: '["dot","notes","zzz","id"]' }))).toEqual(['dot', 'notes', 'id', 'title', 'signal', 'state', 'age', 'action', 'menu'])
    expect(loadColumnOrder(memory({ [COLUMN_ORDER_KEY]: '{not json' }))).toEqual([...COLUMNS])
    expect(loadColumnOrder(memory({ [COLUMN_ORDER_KEY]: '42' }))).toEqual([...COLUMNS])
  })
})

describe('layouts with a column order', () => {
  it('lists the tracks in the saved order in every layout', () => {
    for (const grouped of [false, true]) {
      const wide = layouts(grouped, REORDERED)[0]
      expect(wide?.columns).toEqual([...REORDERED])
      // notes is the flexible 2fr track, title the 1fr track; notes now comes first.
      expect(wide?.template).toBe('10px 120px minmax(0,2fr) minmax(0,1fr) 60px 45px 30px 56px 24px')
    }
  })

  it('hides the same columns at every breakpoint as the default order does, and keeps dot first and menu last', () => {
    const base = layouts(false)
    const moved = layouts(false, REORDERED)
    expect(moved.map((l) => l.hidden)).toEqual(base.map((l) => l.hidden))
    expect(moved.map((l) => l.minWidth)).toEqual(base.map((l) => l.minWidth))
    for (const l of moved) {
      expect(l.columns[0]).toBe('dot')
      expect(l.columns.at(-1)).toBe('menu')
    }
    expect(moved[1]?.columns).toEqual(['dot', 'id', 'title', 'signal', 'state', 'age', 'action', 'menu'])
  })

  it('writes the generated css for the saved order, including the grouped widest template', () => {
    expect(groupedWideTemplate(REORDERED)).toBe('10px 90px minmax(0,2fr) minmax(0,1fr) 60px 45px 30px 52px 24px')
    expect(layoutCss(REORDERED)).toContain('grid-template-columns:10px 90px minmax(0,2fr) minmax(0,1fr) 60px 45px 30px 52px 24px')
    expect(layoutCss()).toBe(layoutCss(COLUMNS))
  })

  it('puts the action widening on the action track wherever it sits', () => {
    const css = layoutCss(['dot', 'action', 'id', 'title', 'signal', 'state', 'age', 'notes', 'menu'])
    expect(css).toContain('.has-queued .row-grid{grid-template-columns:10px 84px 120px')
  })
})
