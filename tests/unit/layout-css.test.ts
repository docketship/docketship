import { describe, expect, it } from 'vitest'
import { ENV_START_EXTRA_PX, groupedWideTemplate, layoutCss, QUEUED_EXTRA_PX, withActionTrack, withEnvStartTrack } from '../../src/page/layout-css.js'
import { COLUMNS, DOT_TRACK, layouts } from '../../src/page/layout.js'

const GROUPED_WIDE_TEMPLATE = groupedWideTemplate(COLUMNS)

// The 30px state track shows an abbreviation at the normal 11px/weight 600 rather than shrinking the
// font (measured unreadable at 6px). Measured in real Chrome via CDP (getBoundingClientRect): "Done",
// the widest abbreviation, runs ~28.4px at 11px, inside the 30px track. See claude-conductor (retired) picker-page-design.md,
// Columns: state.
const NARROW_STATE_RULE =
  '.cell-state{font-size:var(--text-micro);font-weight:600;letter-spacing:0;}.state-full{display:none;}.state-short{display:inline;}'

describe('layoutCss', () => {
  it('emits each layout as its own grid-template-columns, with its hidden columns removed', () => {
    const css = layoutCss()
    for (const grouped of [false, true]) {
      const view = grouped ? '.view-all' : '.view-single:not(.groupby-epic)'
      layouts(grouped).forEach((layout, i) => {
        // The widest grouped layout (James, 2026-09-30) swaps in GROUPED_WIDE_TEMPLATE instead of
        // layout.template: see the dedicated test below for why.
        const template = grouped && i === 0 ? GROUPED_WIDE_TEMPLATE : layout.template
        expect(css).toContain(`${view} .row-grid{grid-template-columns:${template};`)
        for (const col of layout.hidden) expect(css).toContain(`${view} .cell-${col}`)
      })
    }
    expect(css).not.toContain('cell-epic')
  })

  // James, 2026-09-30: at the widest grouped layout (all-projects and by-epic), notes stayed a fixed
  // 130px while title (minmax(40%,1fr)) soaked up every extra pixel on a wide panel, so a short note
  // ("PR #151 ↗") sat in a narrow column next to an overlong title. Verified in Chrome devtools: giving
  // notes a share of the leftover space (0.7fr) and title a smaller share (0.3fr, still floored at 40%)
  // reads better; action also trims 56px to 52px to match. James, 2026-11-02: the 40% floor still held title
  // wider than notes, so title is now minmax(0,1fr) beside notes at minmax(0,2fr). Single-project (ungrouped) is unaffected:
  // its epic column already competes for the same leftover space.
  it('the widest grouped layout gives title a third and notes two thirds of the flexible space, and narrows action to 52px', () => {
    const css = layoutCss()
    expect(GROUPED_WIDE_TEMPLATE).toBe('10px 90px minmax(0,1fr) 60px 45px 30px minmax(0,2fr) 52px 24px')
    for (const view of ['.view-all', '.view-single.groupby-epic']) {
      expect(css).toContain(`${view} .row-grid{grid-template-columns:${GROUPED_WIDE_TEMPLATE};`)
    }
    expect(css).not.toContain(`.view-single:not(.groupby-epic) .row-grid{grid-template-columns:${GROUPED_WIDE_TEMPLATE};`)
  })

  it('every layout below the md breakpoint (768px) shows the short state label at --text-micro (11px on the Rows page); the rest leave state at its default (full word) size', () => {
    const css = layoutCss()
    let sawNarrow = false
    for (const grouped of [false, true]) {
      const view = grouped ? '.view-all' : '.view-single:not(.groupby-epic)'
      const scopedRule = NARROW_STATE_RULE.replace(/\.(cell-state|state-full|state-short)/g, `${view} .$1`)
      for (const layout of layouts(grouped)) {
        if (layout.stateNarrow) {
          expect(css).toContain(scopedRule)
          sawNarrow = true
        }
      }
    }
    expect(sawNarrow).toBe(true)
  })

  it('the wide (45px, >=768px) state track sizes the font from --text-micro, 11px on the Rows page, which fits the full word', () => {
    expect(layoutCss()).toContain('.cell-state{font-size:var(--text-micro);font-weight:600;letter-spacing:-0.01em;}')
  })

  // The by-epic view's root carries both `view-single` and `groupby-epic` (app.tsx), so a selector scoped
  // to plain `.view-single` also matches it. The ungrouped and grouped layouts switch at different widths,
  // so at 815-961px the ungrouped rule hid `.cell-notes` while the grouped template still gave notes a
  // 130px track: every later cell moved one track left and the row menu landed in the action track
  // (James, 2026-09-30, screenshot of #391 at 839px). This test evaluates the generated CSS per root class set.
  describe('cascade per view root (app.tsx class list)', () => {
    interface Rule {
      selector: string
      decls: string
    }

    function rulesAt(css: string, width: number): Rule[] {
      const out: Rule[] = []
      const pattern = /@media \(max-width: (\d+)px\)\{((?:[^{}]*\{[^{}]*\})*)\}|([^{}@]+)\{([^{}]*)\}/g
      for (const m of css.matchAll(pattern)) {
        const inner = m[2] ?? (m[3] === undefined ? '' : `${m[3].trim()}{${m[4] ?? ''}}`)
        if (m[1] !== undefined && width > Number(m[1])) continue
        for (const r of inner.matchAll(/([^{}]+)\{([^{}]*)\}/g)) out.push({ selector: (r[1] ?? '').trim(), decls: r[2] ?? '' })
      }
      return out
    }

    /** `.view-single:not(.groupby-epic) .cell-notes` -> matched against the root's classes; returns the target and specificity. */
    function matchRoot(selector: string, rootClasses: ReadonlySet<string>): { target: string; specificity: number } | null {
      const space = selector.indexOf(' ')
      if (space === -1 || !selector.startsWith('.view-')) return null
      const viewPart = selector.slice(0, space)
      const target = selector.slice(space + 1).trim()
      let specificity = (target.match(/\./g) ?? []).length
      for (const token of viewPart.match(/:not\(\.[\w-]+\)|\.[\w-]+/g) ?? []) {
        specificity += 1
        const negated = token.startsWith(':not(')
        const name = token.replace(/^:not\(\./, '').replace(/^\./, '').replace(/\)$/, '')
        if (negated === rootClasses.has(name)) return null
      }
      return { target, specificity }
    }

    const VIEWS = [
      { name: 'single project', classes: ['view-single'], grouped: false },
      { name: 'all projects', classes: ['view-all'], grouped: true },
      { name: 'single project by epic', classes: ['view-single', 'groupby-epic'], grouped: true },
    ]

    for (const { name, classes, grouped } of VIEWS) {
      it(`${name}: at every width the hidden cells, grid template and state label equal the ${grouped ? 'grouped' : 'ungrouped'} layout`, () => {
        const css = layoutCss()
        const root = new Set(classes)
        const mismatches: string[] = []
        for (let width = 300; width <= 1300; width++) {
          const all = layouts(grouped)
          // The narrowest layout has minWidth 0, so `find` always hits.
          const expected = all.find((l) => width >= l.minWidth) as (typeof all)[number]
          const expectedTemplate = grouped && expected === all[0] ? GROUPED_WIDE_TEMPLATE : expected.template
          const hidden = new Set<string>()
          let template: { value: string; specificity: number } | null = null
          let shortState = false
          for (const rule of rulesAt(css, width)) {
            const hit = matchRoot(rule.selector, root)
            if (hit === null) continue
            const cell = /^\.cell-(\w+)$/.exec(hit.target)
            if (cell !== null && rule.decls.includes('display:none')) hidden.add(cell[1] as string)
            if (hit.target === '.state-short' && rule.decls.includes('display:inline')) shortState = true
            const columns = /grid-template-columns:([^;]+);/.exec(rule.decls)
            if (hit.target === '.row-grid' && columns !== null && (template === null || hit.specificity >= template.specificity)) {
              template = { value: columns[1] as string, specificity: hit.specificity }
            }
          }
          const got = `hidden=${[...hidden].sort().join(',')} template=${template?.value} short=${shortState}`
          const want = `hidden=${[...expected.hidden].sort().join(',')} template=${expectedTemplate} short=${expected.stateNarrow}`
          if (got !== want) mismatches.push(`${width}px: got ${got}; want ${want}`)
        }
        expect(mismatches.slice(0, 3)).toEqual([])
        expect(mismatches).toHaveLength(0)
      })

      // James, 2026-10-08: the expand panel's text lines up with the row's title, so its left padding equals
      // the tracks before the title (dot, and id where shown) plus the 8px column gap after each.
      it(`${name}: at every width the expand panel's left padding equals the tracks before the title`, () => {
        const css = layoutCss()
        const root = new Set(classes)
        const mismatches: string[] = []
        for (let width = 300; width <= 1300; width++) {
          const all = layouts(grouped)
          const expected = all.find((l) => width >= l.minWidth) as (typeof all)[number]
          const template = grouped && expected === all[0] ? GROUPED_WIDE_TEMPLATE : expected.template
          const before = template.split(' ').slice(0, expected.columns.indexOf('title'))
          const want = before.reduce((sum, track) => sum + Number.parseFloat(track) + 8, 0)
          let got: { value: number; specificity: number } | null = null
          for (const rule of rulesAt(css, width)) {
            const hit = matchRoot(rule.selector, root)
            const pad = /padding-left:(\d+)px/.exec(rule.decls)
            if (hit?.target === '.row-expand' && pad !== null && (got === null || hit.specificity >= got.specificity)) {
              got = { value: Number(pad[1]), specificity: hit.specificity }
            }
          }
          if (got?.value !== want) mismatches.push(`${width}px: got ${got?.value}; want ${want}`)
        }
        expect(mismatches.slice(0, 3)).toEqual([])
        expect(mismatches).toHaveLength(0)
      })
    }
  })

  it('centers the epic tree line on the dot column at every layout (PICKER-8)', () => {
    const css = layoutCss()
    // Only the grouped views (all projects, single project by epic) render epic groups.
    for (const view of ['.view-all', '.view-single.groupby-epic']) {
      for (const layout of layouts(true)) {
        expect(css).toContain(`${view} .tree-line{left:${layout.pad + DOT_TRACK / 2}px;}`)
      }
    }
    expect(css).not.toContain('.view-single .tree-line')
  })

  // Issue #199 first tried a conditional fix here (hide theme/appearance labels only below the
  // model picker's compact width), but the header still crushed every label at once above that
  // width (screenshot, James, 2026-10-02: "claude-conduc...", "F...", "T3 Co...", "Syst..." all
  // truncated simultaneously). Theme/appearance (and permission) now go icon-only unconditionally
  // in the component itself (`theme-picker.tsx`/`header.tsx`'s `hidden` class on `SelectValue`),
  // so this module no longer carries a width-dependent rule for them at all.
  it('carries no width-dependent rule for the theme/appearance trigger labels (they are unconditionally icon-only)', () => {
    const css = layoutCss()
    expect(css).not.toContain('.theme-trigger-label')
  })
})

// ENV-4 (#744, James's screenshot): a page with several environments shows the Start dropdown in the action cell. The cell grew by one
// 24px track plus the 4px gap, in every layout and in the header row (`.colheads` is a `.row-grid` too), so no trigger leaks into notes.
describe('layoutCss with the Start environment dropdown (ENV-4, #744)', () => {
  it('widens the action track by one 24px track plus the 4px gap under .env-start, in every layout of every view', () => {
    expect(ENV_START_EXTRA_PX).toBe(28)
    const css = layoutCss()
    for (const grouped of [false, true]) {
      const view = grouped ? '.view-all' : '.view-single:not(.groupby-epic)'
      layouts(grouped).forEach((layout, i) => {
        const template = grouped && i === 0 ? GROUPED_WIDE_TEMPLATE : layout.template
        const widened = withEnvStartTrack(template, layout.columns.indexOf('action'))
        expect(widened).not.toBe(template)
        expect(css).toContain(`${view}.env-start .row-grid{grid-template-columns:${widened};`)
      })
    }
  })

  it('widens only the action track: 56px becomes 84px and the wide grouped 52px becomes 80px', () => {
    expect(withEnvStartTrack('10px minmax(40%,1fr) 45px 56px 24px', 3)).toBe('10px minmax(40%,1fr) 45px 84px 24px')
    expect(withEnvStartTrack(GROUPED_WIDE_TEMPLATE, 7)).toBe('10px 90px minmax(0,1fr) 60px 45px 30px minmax(0,2fr) 80px 24px')
  })

  it('leaves the plain .row-grid rules alone, so one environment renders as before', () => {
    const css = layoutCss()
    const plain = [...css.matchAll(/(\S+) \.row-grid\{grid-template-columns:([^;]*);/g)].filter((m) => !m[1]!.includes('.env-start') && !m[1]!.includes('.has-queued'))
    expect(plain.length).toBeGreaterThan(0)
    for (const m of plain) expect(m[2]).not.toMatch(/\b(84|80)px\b/)
  })
})

// docketship#1497: a queued row shows Cancel, Move to top and Start now, so a page with a queued row (`.has-queued` on the page root)
// widens the action track to three 24px buttons and two 4px gaps, in every layout of every view. Pages without a queued row keep their width.
describe('layoutCss with a queued row (docketship#1497)', () => {
  const actionPx = (template: string, action: number): number => Number.parseFloat(template.split(' ')[action] ?? '')

  it('gives the action track at least 80px under .has-queued, in every layout of every view', () => {
    expect(QUEUED_EXTRA_PX).toBe(28)
    const css = layoutCss()
    for (const grouped of [false, true]) {
      const view = grouped ? '.view-all' : '.view-single:not(.groupby-epic)'
      layouts(grouped).forEach((layout, i) => {
        const template = grouped && i === 0 ? GROUPED_WIDE_TEMPLATE : layout.template
        const action = layout.columns.indexOf('action')
        const widened = withActionTrack(template, action, QUEUED_EXTRA_PX)
        expect(actionPx(widened, action)).toBeGreaterThanOrEqual(80)
        expect(css).toContain(`${view}.has-queued .row-grid{grid-template-columns:${widened};`)
      })
    }
  })

  it('gives the action track four buttons under .env-start.has-queued, where a queued row also shows the environment dropdown', () => {
    const css = layoutCss()
    const template = withActionTrack(withEnvStartTrack(GROUPED_WIDE_TEMPLATE, 7), 7, QUEUED_EXTRA_PX)
    expect(actionPx(template, 7)).toBe(108)
    expect(css).toContain(`.view-all.env-start.has-queued .row-grid{grid-template-columns:${template};`)
  })

  it('leaves the plain .row-grid rules narrower than 80px', () => {
    const css = layoutCss()
    const plain = [...css.matchAll(/(\S+) \.row-grid\{grid-template-columns:([^;]*);/g)].filter((m) => !m[1]!.includes('.has-queued') && !m[1]!.includes('.env-start'))
    expect(plain.length).toBeGreaterThan(0)
    for (const m of plain) expect(m[2]).not.toMatch(/\b(80|84|108|112)px\b/)
  })
})
