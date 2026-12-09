import { describe, expect, it } from 'vitest'
import { COLUMNS, layouts, type Layout } from '../../src/page/layout.js'
import { groupedWideTemplate } from '../../src/page/layout-css.js'

const GROUPED_WIDE_TEMPLATE = groupedWideTemplate(COLUMNS)

// The layout that serves `width`: the widest one whose `minWidth` the width reaches, else the narrowest.
const layoutAt = (width: number, grouped: boolean): Layout => {
  const all = layouts(grouped)
  return all.find((l) => width >= l.minWidth) ?? (all.at(-1) as Layout)
}

// The title track's width at `width`, solved from the layout's template (see `resolveTracks`).
const titleWidth = (layout: Layout, width: number): number => resolveTracks(layout.template, layout.columns, layout.pad, width).title as number

const WIDTHS = [320, 360, 419, 420, 507, 559, 560, 600, 654, 759, 760, 800, 1000, 1400]

describe('grid layouts', () => {
  for (const grouped of [false, true]) {
    for (const width of WIDTHS) {
      it(`${grouped ? 'all-projects' : 'single-project'} at ${width}px: every track is a visible column, and title keeps >= 40% of the row unless notes shares the flexible space`, () => {
        const layout = layoutAt(width, grouped)
        const content = width - 2 * layout.pad
        const hasNotes = layout.columns.includes('notes')
        if (!hasNotes) expect(titleWidth(layout, width)).toBeGreaterThanOrEqual(0.4 * content)
        const tracks = layout.template.split(' ').filter((t) => !t.startsWith('minmax('))
        // one track per visible column: the title track is `minmax(40%,1fr)` (`minmax(0,1fr)` beside the flexible notes track), the rest fixed px
        expect(layout.template.match(hasNotes ? /minmax\(0,1fr\)/g : /minmax\(40%,1fr\)/g)?.length).toBe(1)
        expect(tracks.length + 1 + (hasNotes ? 1 : 0)).toBe(layout.columns.length)
        expect(layout.hidden.every((c) => !layout.columns.includes(c))).toBe(true)
        expect([...layout.columns, ...layout.hidden].sort()).toEqual([...COLUMNS].sort())
        const others = layout.template.split(' ').filter((t) => t.endsWith('px')).map((t) => Number.parseInt(t, 10))
        expect(titleWidth(layout, width)).toBeGreaterThan(Math.max(...others))
      })
    }
  }

  it('at 600px the single-project view drops notes and keeps action directly after age, menu last', () => {
    const { columns } = layoutAt(600, false)
    expect(columns).not.toContain('notes')
    expect(columns.slice(-3)).toEqual(['age', 'action', 'menu'])
  })

  it('at 1000px the single-project view shows every column, action directly after notes, menu last', () => {
    expect(layoutAt(1000, false).columns).toEqual([
      'dot',
      'id',
      'title',
      'signal',
      'state',
      'age',
      'notes',
      'action',
      'menu',
    ])
  })

  // GRAPH-8: a story's ladder id (`GRAPH-586`) already carries its epic prefix, so no view has an epic column;
  // the row menu's "Go to Epic" links the epic instead (James, 2026-10-07).
  it('no view has an epic column', () => {
    for (const grouped of [false, true]) for (const layout of layouts(grouped)) expect(layout.columns).not.toContain('epic')
  })

  it('the widest single-project layout gives id a 120px track (James, 2026-11-10, devtools-measured)', () => {
    expect(layouts(false)[0]?.template).toBe('10px 120px minmax(0,1fr) 60px 45px 30px minmax(0,2fr) 56px 24px')
  })

  it('drops columns in the design order: notes, signal, then age and id together (state outlasts age)', () => {
    const single = layouts(false).map((l) => l.hidden)
    expect(single.map((h) => h.join(','))).toEqual(['', 'notes', 'notes,signal', 'notes,signal,age,id'])
  })

  it('at 360px a row is dot, title, state, the icon action and the ⋯ menu (PICKER-13: never dropped), with no age', () => {
    for (const grouped of [false, true]) {
      const layout = layoutAt(360, grouped)
      expect(layout.columns).toEqual(['dot', 'title', 'state', 'action', 'menu'])
      expect(layout.compact).toBe(true)
    }
  })

  it('the state track is 45px at or above the md breakpoint (768px) and 30px below it, never wider than 45', () => {
    for (const grouped of [false, true]) {
      for (const layout of layouts(grouped)) {
        const stateTrackPx = Number.parseInt(
          layout.template.split(' ')[layout.columns.indexOf('state')] ?? '0',
          10,
        )
        expect(stateTrackPx).toBeLessThanOrEqual(45)
        if (layout.minWidth >= 768) {
          expect(stateTrackPx).toBe(45)
          expect(layout.stateNarrow).toBe(false)
        } else {
          expect(stateTrackPx).toBe(30)
          expect(layout.stateNarrow).toBe(true)
        }
      }
    }
  })

  it('no layout below the md breakpoint keeps the wide (45px) state track', () => {
    for (const grouped of [false, true]) {
      for (const layout of layouts(grouped)) {
        if (layout.minWidth < 768) expect(layout.stateNarrow).toBe(true)
      }
    }
  })

})

// The notes cell is the one James reads (2026-11-02), so wherever notes shows it gets more of the row than the title.
// `resolveTracks` solves a template the way CSS grid does: px tracks first, then the fr tracks split what is left.
function resolveTracks(template: string, columns: readonly string[], pad: number, width: number): Record<string, number> {
  const tracks = template.split(' ')
  const px = tracks.reduce((sum, track) => sum + (track.endsWith('px') ? Number.parseFloat(track) : 0), 0)
  const frOf = (track: string) => Number.parseFloat(/,([\d.]+)fr\)$/.exec(track)?.[1] ?? '0')
  const totalFr = tracks.reduce((sum, track) => sum + frOf(track), 0)
  const leftover = width - 2 * pad - 8 * (tracks.length - 1) - px
  return Object.fromEntries(
    columns.map((column, i) => {
      const track = tracks[i] as string
      return [column, track.endsWith('px') ? Number.parseFloat(track) : (leftover * frOf(track)) / totalFr]
    }),
  )
}

describe('notes column width', () => {
  // 960px, not 900px: the 120px id track (James, 2026-11-10) raised the widest layout's floor to 939px, so a 900px panel drops notes.
  const DESKTOP_WIDTHS = [960, 1000, 1200, 1400]
  for (const [name, grouped] of [['single-project', false], ['all-projects', true]] as const) {
    for (const width of DESKTOP_WIDTHS) {
      it(`${name} at ${width}px: the notes track is wider than the title track`, () => {
        const layout = layoutAt(width, grouped)
        const template = grouped && layout === layouts(grouped)[0] ? GROUPED_WIDE_TEMPLATE : layout.template
        const widths = resolveTracks(template, layout.columns, layout.pad, width)
        expect(widths.notes).toBeGreaterThan(widths.title as number)
      })
    }
  }

  it('every layout that shows notes gives notes more width than title, at every width it serves up to 1400px', () => {
    for (const grouped of [false, true]) {
      const all = layouts(grouped)
      for (const layout of all.filter((l) => l.columns.includes('notes'))) {
        const template = grouped && layout === all[0] ? GROUPED_WIDE_TEMPLATE : layout.template
        for (let width = layout.minWidth; width <= 1400; width++) {
          const widths = resolveTracks(template, layout.columns, layout.pad, width)
          expect(widths.notes, `${grouped ? 'grouped' : 'ungrouped'} at ${width}px`).toBeGreaterThan(widths.title as number)
        }
      }
    }
  })
})

