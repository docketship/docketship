// reqts/needs-card-visual-audit.md: every card shape in tests/fixtures/cards/shapes.ts renders on the real v2 /needs page at 390px and 1280px, and its DOM record goes through
// cardVisualProblems (V1 to V4, V6, V8, V10). tests/fixtures/cards/visual-baseline.json lists the problems that exist today: a new problem fails the test, and so does a
// baseline entry that no longer occurs, so the baseline only shrinks. UPDATE_VISUAL_BASELINE=1 rewrites it. A machine without Chromium skips the file.
import { readFileSync, writeFileSync } from 'node:fs'
import type { Browser, Route } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cardVisualProblems, type CardDom } from '../../src/core/card-visual.js'
import { setOwner, type Owner } from '../../src/core/owner.js'
import { layoutCss } from '../../src/page/layout-css.js'
import { pageHtml } from '../../src/page/html.js'
import { themeCss } from '../../src/page/theme-css.js'
import { buildRow, OWNER_NAME, SHAPES } from '../fixtures/cards/shapes.js'
import { chromiumInstalled, buildPageBundle } from '../helpers/browser-harness.js'

const ORIGIN = 'https://needs.test'
const WIDTHS = [390, 1280] as const
const BASELINE = new URL('../fixtures/cards/visual-baseline.json', import.meta.url)
const UPDATE = process.env['UPDATE_VISUAL_BASELINE'] === '1'
const FIXTURE_OWNER: Owner = { login: 'alex', name: OWNER_NAME }

type Baseline = Record<string, Record<string, string[]>>

const runnable = await chromiumInstalled()

let browser: Browser
let previousOwner: Owner
let pageJs = ''
let pageCss = ''
/** shape slug, then width, to the sorted distinct problem ids. */
const found: Baseline = {}
/** `slug:width` to the problem details, for a failure message. */
const details = new Map<string, string[]>()

const json = (route: Route, body: unknown): Promise<void> => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
const asset = (route: Route, body: string, contentType: string): Promise<void> => route.fulfill({ status: 200, contentType, body })

/** Runs in the browser: the card's elements in DOM order, each with a role taken from the page's own classes and data attributes. */
const READ_CARD = (): Array<{ text: string; role: string; box: { x: number; y: number; w: number; h: number }; fontSize: number; fontWeight: number; color: string; recommended?: boolean }> => {
  const card = document.querySelector('[data-testid="v2-needs-card"]')
  if (card === null) return []
  const COPY = '[data-run] > div > button.v2-ghost'
  const roles: Array<[string, string]> = [
    ['headline', '.v2-nd-headline'],
    ['header', '[data-insight] > .v2-cap, [data-region="why"] > .v2-cap, [data-region="story"] > .v2-cap, [data-part] > .v2-cap, [data-region="do"] > div:first-child > .v2-cap:first-child, [data-fold] > button, [data-run] > div:first-child'],
    ['body', '[data-insight] > div:not(.v2-cap), [data-region="why"] > .v2-muted, [data-part="why"], [data-no-brief], [data-ac-steps], [data-part="story-what"] > div:not(.v2-cap), [data-part="what"] > div:not(.v2-cap), [data-story], [data-run-gate], [data-run-where], [data-run-changes]'],
    ['recommendation', '[data-rec-box]'],
    ['run-block', '[data-run-block]'],
    ['button', `[data-v2-choice], .v2-nd-toggle, [data-region="do"] .v2-ghost, .v2-nd-act-buttons > *, ${COPY}`],
  ]
  const all = Array.from(card.querySelectorAll('*'))
  const skip = (el: Element): boolean => el.closest('.v2-nd-confirm, .v2-nd-flag, .v2-nd-open, .v2-nd-act-label') !== null
  const out: Array<ReturnType<typeof READ_CARD>[number] & { el: Element }> = []
  for (const el of all) {
    const hit = roles.find(([, selector]) => el.matches(selector))
    if (hit === undefined) continue
    const role = hit[0]
    // A run block's Copy button is the run's action; its paste-back controls are not choices. A choice nested in another choice counts once.
    if (role === 'button' && (skip(el) || (el.closest('[data-run]') !== null && !el.matches(COPY)) || out.some((o) => o.role === 'button' && o.el.contains(el)))) continue
    const box = el.getBoundingClientRect()
    const text = ((el as HTMLElement).innerText ?? el.textContent ?? '').trim()
    if (text === '' || box.width === 0 || box.height === 0) continue
    const style = getComputedStyle(el)
    const item: (typeof out)[number] = {
      el, text, role, box: { x: box.x + window.scrollX, y: box.y + window.scrollY, w: box.width, h: box.height },
      fontSize: parseFloat(style.fontSize), fontWeight: parseInt(style.fontWeight, 10), color: style.color,
    }
    if (role === 'button') item.recommended = el.matches(COPY) ? el.closest('[data-run]')?.querySelector('[data-run-pick]') != null : el.querySelector('[data-pick]') !== null
    out.push(item)
  }
  return out.map(({ el: _el, ...rest }) => rest)
}

beforeAll(async () => {
  previousOwner = setOwner(FIXTURE_OWNER)
  if (!runnable) return
  ;({ js: pageJs, css: pageCss } = await buildPageBundle())
  browser = await (await import('playwright-core')).chromium.launch()
  for (const width of WIDTHS) {
    for (const [index, shape] of SHAPES.entries()) {
      // A context per card: the page keeps its rows between loads, so one context would show the first card every time.
      const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: true })
      await context.clock.setFixedTime(new Date('2026-12-22T10:00:00Z'))
      const page = await context.newPage()
      const row = { ...buildRow(shape, index), updatedAt: '2026-12-21T10:00:00Z' }
      await page.route(`${ORIGIN}/**`, (route) => {
        const path = new URL(route.request().url()).pathname
        if (path === '/needs') return asset(route, pageHtml(null, null, 'needs-test', undefined, null, false, 'same-origin'), 'text/html; charset=utf-8')
        if (path === '/page.js') return asset(route, pageJs, 'text/javascript; charset=utf-8')
        if (path === '/page.css') return asset(route, pageCss, 'text/css; charset=utf-8')
        if (path === '/layout.css') return asset(route, layoutCss(), 'text/css; charset=utf-8')
        if (path === '/theme.css') return asset(route, themeCss(), 'text/css; charset=utf-8')
        if (path === '/api/rows') return json(route, { data: [row] })
        if (path === '/api/autostart-repos') return json(route, { repos: [] })
        return route.fulfill({ status: 404, contentType: 'application/json', body: '{"message":"needs visual test stub: no route"}' })
      })
      await page.goto(`${ORIGIN}/needs`, { waitUntil: 'domcontentloaded' })
      await page.waitForSelector('.v2-nd-grid', { timeout: 15_000 })
      const elements = await page.evaluate(READ_CARD)
      await context.close()
      const dom: CardDom = { viewport: { w: width }, elements: elements as CardDom['elements'] }
      const problems = cardVisualProblems(dom)
      const ids = [...new Set(problems.map((p) => p.id))].sort()
      if (ids.length > 0) (found[shape.slug] ??= {})[String(width)] = ids
      details.set(`${shape.slug}:${width}`, problems.map((p) => `${p.id}: ${p.detail}`))
    }
  }
}, 600_000)

afterAll(async () => {
  setOwner(previousOwner)
  await browser?.close()
})

const sortedKeys = (record: Baseline): Baseline => Object.fromEntries(Object.keys(record).sort().map((k) => [k, record[k]!]))

const baseline = (): Baseline => JSON.parse(readFileSync(BASELINE, 'utf8')) as Baseline

describe.skipIf(!runnable)('reqts/needs-card-visual-audit.md: Needs-you card visual checks', () => {
  it('rewrites the baseline when UPDATE_VISUAL_BASELINE=1', () => {
    if (!UPDATE) return
    writeFileSync(BASELINE, `${JSON.stringify(sortedKeys(found), null, 2)}\n`)
  })

  for (const shape of SHAPES) {
    for (const width of WIDTHS) {
      it(`${shape.slug} at ${width}px has no problem beyond the baseline`, () => {
        if (UPDATE) return
        const known = baseline()[shape.slug]?.[String(width)] ?? []
        const now = found[shape.slug]?.[String(width)] ?? []
        const added = now.filter((id) => !known.includes(id))
        const gone = known.filter((id) => !now.includes(id))
        expect({ added, why: added.length === 0 ? [] : details.get(`${shape.slug}:${width}`) }).toEqual({ added: [], why: [] })
        expect({ fixedButStillListed: gone }).toEqual({ fixedButStillListed: [] })
      })
    }
  }

  it('lists no shape in the baseline that the fixtures no longer hold', () => {
    if (UPDATE) return
    const slugs = new Set(SHAPES.map((s) => s.slug))
    expect(Object.keys(baseline()).filter((slug) => !slugs.has(slug))).toEqual([])
  })
})
