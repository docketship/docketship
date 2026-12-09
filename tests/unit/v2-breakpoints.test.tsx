// @vitest-environment jsdom
// docketship#5086: the /v2 home lays out in four width bands (>=1440, 1024-1439, 720-1023, <720). The band edges live in one module; the stylesheet's media queries must use the same edges,
// The header is docketship#5089's (hamburger at 760px and below), tested in home-v2.test.tsx.
import { readFileSync } from 'node:fs'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { bandOf, V2_BAND_STARTS } from '../../src/page/v2/bands.js'
import { HomeV2 } from '../../src/page/v2/home-v2.js'
import { v2Env, v2Props } from '../helpers/home-v2-props.js'
import './../helpers/test-owner.js'

afterEach(cleanup)

describe('bandOf', () => {
  it.each([
    [2560, 'wide'], [1440, 'wide'], [1439, 'desktop'], [1280, 'desktop'], [1024, 'desktop'],
    [1023, 'tablet'], [768, 'tablet'], [720, 'tablet'], [719, 'phone'], [390, 'phone'], [360, 'phone'], [320, 'phone'],
  ] as const)('puts a %ipx viewport in the %s band', (width, band) => {
    expect(bandOf(width)).toBe(band)
  })
})

describe.each([
  // 760 is the hamburger's edge (docketship#5089), not a layout band.
  ['home-v2.css', [V2_BAND_STARTS.wide - 1, V2_BAND_STARTS.desktop - 1, 760, V2_BAND_STARTS.tablet - 1]],
  // Rows keeps its side panels beside the rows only from the wide band: below it the 340px column squeezes the row grid.
  ['rows-v2.css', [V2_BAND_STARTS.wide - 1, V2_BAND_STARTS.tablet - 1]],
] as const)('%s media queries', (file, want) => {
  const css = readFileSync(`src/page/v2/${file}`, 'utf8')
  it('step down at one pixel under a band start and nowhere else', () => {
    const queries = [...css.matchAll(/@media \(max-width: (\d+)px\)/g)].map((m) => Number(m[1]))
    expect([...new Set(queries)].sort((x, y) => y - x)).toEqual(want)
    expect(css.match(/@media/g)?.length).toBe(queries.length)
  })
})

// docketship#5471: layout overflows at 1024 and 390 px. The CSS guards read the stylesheets; the markup guards render the page.
const css = (file: string): string => readFileSync(`src/page/v2/${file}`, 'utf8')
/** The declarations of the `@media (max-width: <px>px) { ... }` block, or '' when the sheet has none. */
const mediaBlock = (sheet: string, px: number): string => {
  const at = sheet.indexOf(`@media (max-width: ${px}px) {`)
  if (at < 0) return ''
  let depth = 0
  for (let i = sheet.indexOf('{', at); i < sheet.length; i += 1) {
    if (sheet[i] === '{') depth += 1
    if (sheet[i] === '}' && (depth -= 1) === 0) return sheet.slice(at, i + 1)
  }
  return ''
}

describe('docketship#5471 stylesheets', () => {
  it('collapses the Rows side panels under the rows below 1440 px so TITLE keeps its width', () => {
    expect(mediaBlock(css('rows-v2.css'), 1439)).toMatch(/\.v2-rows-grid \{ grid-template-columns: minmax\(0, 1fr\) !important; \}/)
  })

  it('gives every FlowBoard column a floor width and scrolls the board sideways instead of crushing the columns', () => {
    const board = css('rows-v2-views.css').match(/\.v2-fboard \{([^}]*)\}/)?.[1] ?? ''
    expect(board).toMatch(/grid-template-columns: repeat\(7, minmax\((1[1-9]\d|[2-9]\d\d)px, 1fr\)\)/)
    expect(board).toContain('overflow-x: auto')
  })

  it('stacks a carried lesson on a phone so its title keeps the row', () => {
    expect(mediaBlock(css('rows-v2-expand.css'), 719)).toMatch(/\.v2-ex-lesson \{ grid-template-columns: 54px minmax\(0, 1fr\)/)
  })

  it('indents the attempts list and the attempts chooser by a class that a phone drops', () => {
    expect(css('rows-v2-expand.css')).toMatch(/\.v2-row-indent \{ padding-left: 82px; \}/)
    expect(mediaBlock(css('rows-v2-expand.css'), 719)).toMatch(/\.v2-row-indent \{ padding-left: 0; \}/)
  })

  it('caps the Templates textarea height so a long template scrolls inside the box', () => {
    const text = css('settings-v2.css').match(/\.v2-set-text \{([^}]*)\}/)?.[1] ?? ''
    expect(text).toMatch(/max-height: \d+(vh|px)/)
    expect(text).toContain('overflow')
  })

  it.each([[1439, '44px'], [1023, '52px']])('keeps the Moving note row on the same second column as a Moving row at <= %ipx', (px, track) => {
    const home = css('home-v2.css')
    expect(mediaBlock(home, px)).toMatch(new RegExp(`\\.v2-mv \\{ grid-template-columns: 104px ${track} `))
    expect(mediaBlock(home, px)).toMatch(new RegExp(`\\.v2-mv-note \\{ grid-template-columns: 104px ${track} minmax\\(0, 1fr\\); \\}`))
  })

  it('lets a Needs press error span the full width of the two-column phone action grid', () => {
    expect(mediaBlock(css('needs-v2.css'), 719)).toMatch(/\.v2-nd-act-buttons > \.v2-err \{ grid-column: 1 \/ -1; \}/)
  })

  it('gives the Needs next-up row a minimum height, not a fixed one, so zoomed text is not cut off', () => {
    const next = css('needs-v2.css').match(/\.v2-nd-next \{([^}]*)\}/)?.[1] ?? ''
    expect(next).toContain('min-height: 40px')
    expect(next).not.toMatch(/(^|[ ;])height: 40px/)
  })
})

describe('docketship#5471 Home markup', () => {
  const widthIs = (value: number): void => { Object.defineProperty(window, 'innerWidth', { configurable: true, value }) }
  afterEach(() => widthIs(1440))

  it('draws busy, open and reserved Fleet squares at one outer size whatever box-sizing the band sets', async () => {
    widthIs(1280)
    render(<HomeV2 {...v2Props()} />)
    const squares = await screen.findByRole('img', { name: /busy, .* open, .* reserved/ })
    const kids = [...squares.children] as HTMLElement[]
    expect(kids.length).toBeGreaterThan(2)
    for (const kid of kids) {
      expect(kid.style.boxSizing).toBe('border-box')
      expect(kid.style.width).toBe('12px')
      expect(kid.style.height).toBe('12px')
    }
  })

  it('clamps a CPU bar above 100% to the track and still prints the reading', async () => {
    widthIs(1440)
    const hot = { ...v2Env, machines: [{ ...v2Env.machines[0]!, cpuBusy: 1.4 }] }
    render(<HomeV2 {...v2Props({ loadEnv: async () => hot })} />)
    const reading = await screen.findByText(/^140%/)
    const bar = reading.previousElementSibling?.firstElementChild as HTMLElement
    expect(bar.style.width).toBe('100%')
  })

  it('wraps the wide By repo table in a box that scrolls sideways', async () => {
    widthIs(1280)
    render(<HomeV2 {...v2Props()} />)
    const table = (await screen.findAllByRole('table')).find((t) => t.textContent?.includes('CLOSED / DAY'))!
    expect(table.parentElement?.style.overflowX).toBe('auto')
  })

  it('keeps a By repo card 44 px tall closed and open', async () => {
    widthIs(390)
    render(<HomeV2 {...v2Props()} />)
    const card = (await screen.findAllByTestId('v2-repo-card'))[0]!
    const toggle = within(card).getAllByRole('button')[0]!
    expect(toggle.style.minHeight).toBe('44px')
    fireEvent.click(toggle)
    expect(within(card).getAllByRole('button')[0]!.style.minHeight).toBe('44px')
    expect(within(card).getAllByRole('button')[0]!.style.height).toBe('')
  })
})
