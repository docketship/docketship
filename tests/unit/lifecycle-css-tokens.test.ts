// STL-14: the lifecycle views (swimlane, Flow, Stuck, Board) take every colour from the page's CSS tokens, so dark mode follows the theme; and they fit a 390 px phone without a page-level horizontal scroll.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string): string => readFileSync(new URL(`../../src/page/${path}`, import.meta.url), 'utf8')
const FILES = ['story-path.css', 'flow-view.css']
const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '')
const LITERAL = /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\(|:\s*(?:white|black|red|green|blue|gray|grey|yellow|orange|purple|pink|silver|navy|teal)\b/

describe.each(FILES)('%s', (file) => {
  const css = stripComments(read(file))
  it('holds no hex, rgb or named colour literal', () => {
    expect(LITERAL.exec(css)?.[0]).toBeUndefined()
  })
  it('names only tokens the page defines', () => {
    const defined = new Set([...(read('styles.css') + read('theme-css.ts') + read('home.css') + read('header.css')).matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]))
    const used = [...css.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1] as string)
    expect(used.length).toBeGreaterThan(5)
    expect(used.filter((name) => !defined.has(name))).toEqual([])
  })
})

describe('phone width', () => {
  const flow = stripComments(read('flow-view.css'))
  const path = stripComments(read('story-path.css'))
  it('scrolls the Stuck table and the step table inside their own boxes', () => {
    expect(flow).toMatch(/\.flow-table-scroll\s*\{[^}]*overflow-x:\s*auto/)
    expect(path).toMatch(/\.swimlane-scroll\s*\{[^}]*overflow-x:\s*auto/)
    expect(path).toMatch(/\.swimlane-steps-scroll\s*\{[^}]*overflow-x:\s*auto/)
  })
  it('wraps the Board columns with a column minimum that fits two per 390 px row', () => {
    const min = /\.flow-board\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\((\d+)px/.exec(flow)?.[1]
    expect(Number(min)).toBeGreaterThan(0)
    expect(Number(min)).toBeLessThanOrEqual(150)
  })
})
