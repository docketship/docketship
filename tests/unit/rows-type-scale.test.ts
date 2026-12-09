// The Rows page (/rows) reads the epic band's type scale: 16px at most, every `font-size` a `var(--text-*)` token, the five tokens
// set on `.rows-page` so the home and Priority pages keep their own sizes. The css files below are the ones the Rows view renders.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { layoutCss } from '../../src/page/layout-css.js'

const read = (file: string): string => readFileSync(new URL(`../../src/page/${file}`, import.meta.url), 'utf8')
// Not scanned: home.css, band.css, env-panel.css and repo-selector.css (the home, Priority and needs pages), and story-path.css (see "the swimlane" below).
const ROWS_CSS_FILES = ['styles.css', 'header.css', 'row.css', 'cells.css', 'expand.css', 'dag.css', 'flow-view.css']

interface Rule {
  selectors: string[]
  media: string
  body: string
}

const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '')
const oneLine = (selector: string): string => selector.replace(/\s+/g, ' ').trim()

/** Flat list of style rules, each with the `@media` prelude it sits in (empty at the top level). `@keyframes` and `@font-face` bodies are skipped. */
function parseRules(css: string, media = ''): Rule[] {
  const rules: Rule[] = []
  let i = 0
  const text = stripComments(css)
  while (i < text.length) {
    const open = text.indexOf('{', i)
    if (open === -1) break
    const prelude = text.slice(i, open).trim()
    let depth = 1
    let j = open + 1
    while (j < text.length && depth > 0) {
      if (text[j] === '{') depth += 1
      if (text[j] === '}') depth -= 1
      j += 1
    }
    const body = text.slice(open + 1, j - 1)
    if (prelude.startsWith('@media') || prelude.startsWith('@supports') || prelude.startsWith('@layer')) rules.push(...parseRules(body, prelude))
    else if (!prelude.startsWith('@')) rules.push({ selectors: prelude.split(',').map(oneLine).filter(Boolean), media, body })
    i = j
  }
  return rules
}

/** Every `font-size` (and `font:` shorthand with a size) declaration in `rule`. */
const sizeDeclarations = (rule: Rule): string[] => [
  ...[...rule.body.matchAll(/(?:^|[;\s])font-size\s*:\s*([^;]+)/g)].map((m) => (m[1] as string).trim()),
  ...[...rule.body.matchAll(/(?:^|[;\s])font\s*:\s*([^;]*\d(?:px|rem|em)[^;]*)/g)].map((m) => (m[1] as string).trim()),
]

const TOKEN = /^var\(--text-(?:micro|caption|label|body|title)\)(?:\s*!important)?$/

/** The build stamp is a `body > div` outside the page root, on every page; it computes 12px, a step of the Rows scale. */
const BUILD_STAMP = "body > div[style*='position:fixed']"
/** Element selectors every page shares (the home, needs and stats pages carry a `header`, `select` or text input). Their px stays for those pages; `.rows-page <selector>` reads a token for Rows. */
const SHARED_WITH_OTHER_PAGES = ['header a', 'header select', 'header button', 'select', "input[type='search']", "input[type='text']"]
/** `body` sets the page's base size on every page: 14px, the Rows scale's body step. */
const BODY = 'body'
/** iOS zooms a focused input under 16px, so the filter input keeps 16px at phone width. */
const PHONE_INPUT = { selector: '.row-filter', media: '(max-width: 640px)', value: '16px' }

const files = ROWS_CSS_FILES.map((file) => ({ name: file, rules: parseRules(read(file)) }))
const allRules = [...files.flatMap((f) => f.rules.map((r) => ({ ...r, source: f.name }))), ...parseRules(layoutCss()).map((r) => ({ ...r, source: 'layout-css.ts' }))]

describe('the Rows page type scale', () => {
  it('reads every css file and the generated layout css (the scan finds the rules it is meant to check)', () => {
    expect(allRules.length).toBeGreaterThan(300)
    expect(allRules.flatMap(sizeDeclarations).length).toBeGreaterThan(100)
  })

  it('sets every font-size from a var(--text-*) token, outside the named exceptions', () => {
    const violations: string[] = []
    for (const rule of allRules) {
      for (const value of sizeDeclarations(rule)) {
        if (value === 'inherit' || TOKEN.test(value)) continue
        for (const selector of rule.selectors) {
          if (selector === BUILD_STAMP) continue
          if (selector === BODY && value.startsWith('14px/')) continue
          if (SHARED_WITH_OTHER_PAGES.includes(selector)) continue
          if (selector === PHONE_INPUT.selector && rule.media.includes(PHONE_INPUT.media) && value === PHONE_INPUT.value) continue
          violations.push(`${rule.source}: ${rule.media === '' ? '' : `${rule.media} `}${selector} { font-size: ${value} }`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('gives each shared element selector a .rows-page rule that reads a token', () => {
    const missing = SHARED_WITH_OTHER_PAGES.filter((selector) => {
      return !allRules.some((rule) => rule.selectors.includes(`.rows-page ${selector}`) && sizeDeclarations(rule).some((v) => TOKEN.test(v)))
    })
    expect(missing).toEqual([])
  })

  it('sets the five tokens to 11, 12, 13, 14 and 16px on .rows-page, and no other token on it', () => {
    const scope = allRules.filter((rule) => rule.selectors.includes('.rows-page') && rule.media === '')
    const declared = Object.fromEntries(scope.flatMap((rule) => [...rule.body.matchAll(/(--[a-z-]+)\s*:\s*([^;]+)/g)].map((m) => [m[1] as string, (m[2] as string).trim()])))
    expect(declared).toEqual({ '--text-micro': '11px', '--text-caption': '12px', '--text-label': '13px', '--text-body': '14px', '--text-title': '16px' })
  })

  it('leaves the :root and .home scales alone, so the home and Priority pages keep their sizes', () => {
    const root = allRules.find((rule) => rule.selectors.includes(':root') && rule.body.includes('--text-micro'))
    expect(root?.body.replace(/\s+/g, ' ')).toContain('--text-micro: 12px; --text-caption: 13px; --text-label: 14px; --text-body: 16px; --text-title: 19px;')
    const home = parseRules(read('home.css')).find((rule) => rule.selectors.includes('.home') && rule.body.includes('--text-caption'))
    expect(home?.body.trim()).toBe('--text-caption: 14px; --text-label: 15px; --text-body: 17px;')
  })

  // The swimlane is an SVG drawn in viewBox units at measured geometry (story-path.css), so its 10 and 11px svg sizes stay literal (its other sizes read tokens); neither is above the scale's 11px.
  it('keeps the swimlane svg text at 11px or less', () => {
    const sizes = parseRules(read('story-path.css')).flatMap(sizeDeclarations)
    expect(sizes.length).toBeGreaterThan(0)
    expect(sizes.filter((size) => !TOKEN.test(size) && !['10px', '11px'].includes(size))).toEqual([])
  })

  it('keeps the filter input at 16px at phone width, so iOS does not zoom on focus', () => {
    const phone = allRules.filter((rule) => rule.selectors.includes(PHONE_INPUT.selector) && rule.media.includes(PHONE_INPUT.media) && sizeDeclarations(rule).includes(PHONE_INPUT.value))
    expect(phone.length).toBeGreaterThan(0)
  })
})
