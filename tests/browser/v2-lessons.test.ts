// docketship#5082 (reqts/v2-subpages.md, Done when): /v2/lessons with the approved mockup's own data renders under 1% differing pixels against that mockup, with its panel box within 1px.
// The page is the vite build of `src/page/main.tsx` in real Chromium; every request is a route stub. Both the mockup and the page are drawn with the fallback fonts (Google Fonts is aborted), so the diff
// measures layout and color and needs no network. The header is docketship#5089's, which differs from the mockup's by design, so each comparison starts at the status line.
// `V2_SHOTS=<dir>` also writes the three images of each variant. Like tests/browser/home.test.ts, a machine without Chromium skips it.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page, Route } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { layoutCss } from '../../src/page/layout-css.js'
import { pageHtml } from '../../src/page/html.js'
import { themeCss } from '../../src/page/theme-css.js'
import { pixelDiff } from '../helpers/pixel-diff.js'
import type { PageLesson } from '../../src/page/lessons-api.js'
import { MOCKUP_LESSONS, MOCKUP_NOW, pageLesson } from '../helpers/v2-lessons-mockup.js'
import { chromiumInstalled, buildPageBundle } from '../helpers/browser-harness.js'

const root = fileURLToPath(new URL('../..', import.meta.url))
const ORIGIN = 'https://lessons.test'

const runnable = await chromiumInstalled()
const hasMockups = existsSync(join(root, 'reqts/mockups/v2-subpages'))

let browser: Browser
let pageJs = ''
let pageCss = ''

beforeAll(async () => {
  if (!runnable) return
  // One build per source state, shared by every browser spec (tests/helpers/browser-harness.ts).
  ;({ js: pageJs, css: pageCss } = await buildPageBundle())
  browser = await (await import('playwright-core')).chromium.launch()
}, 180_000)

afterAll(async () => {
  await browser?.close()
})

const asset = (route: Route, body: string, contentType: string): Promise<void> => route.fulfill({ status: 200, contentType, body })

/** A tab `width` px wide on `path`: the built page, or a mockup file under `/mockup/`. */
async function open(path: string, width: number, theme: 'light' | 'dark', lessons: PageLesson[] = MOCKUP_LESSONS): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme })
  await context.clock.setFixedTime(new Date(MOCKUP_NOW))
  await context.addInitScript(`try { localStorage.setItem('v2-theme', ${JSON.stringify(theme)}) } catch {}`)
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.abort())
  const page = await context.newPage()
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.startsWith('/mockup/')) return asset(route, await readFile(join(root, 'reqts/mockups/v2-subpages', url.pathname.slice('/mockup/'.length)), 'utf8'), 'text/html; charset=utf-8')
    if (url.pathname === '/v2/lessons') return asset(route, pageHtml(null, null, 'v2-lessons-test', undefined, null, false, 'same-origin'), 'text/html; charset=utf-8')
    if (url.pathname === '/page.js') return asset(route, pageJs, 'text/javascript; charset=utf-8')
    if (url.pathname === '/page.css') return asset(route, pageCss, 'text/css; charset=utf-8')
    if (url.pathname === '/layout.css') return asset(route, layoutCss(), 'text/css; charset=utf-8')
    if (url.pathname === '/theme.css') return asset(route, themeCss(), 'text/css; charset=utf-8')
    if (url.pathname === '/api/lessons') return asset(route, JSON.stringify({ total: lessons.length, data: lessons.slice(Number(url.searchParams.get('$skip') ?? 0)) }), 'application/json')
    return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ message: `lessons test stub: no ${route.request().method()} ${url.pathname}` }) })
  })
  await page.goto(`${ORIGIN}${path}`, { waitUntil: 'domcontentloaded' })
  return { page, close: () => context.close() }
}

type Box = [x: number, y: number, width: number, height: number]
/** An element's box in page coordinates. */
const boxOf = (page: Page, selector: string): Promise<Box> =>
  page.locator(selector).first().evaluate((el): Box => {
    const r = el.getBoundingClientRect()
    return [r.left, r.top + window.scrollY, r.width, r.height]
  })

interface Variant {
  name: string
  mockup: string
  width: number
  theme: 'light' | 'dark'
}

const VARIANTS: Variant[] = [
  { name: 'light-1440', mockup: 'lessons.html', width: 1440, theme: 'light' },
  { name: 'dark-1440', mockup: 'lessons-dark.html', width: 1440, theme: 'dark' },
  { name: 'light-768', mockup: 'lessons-768.html', width: 768, theme: 'light' },
  { name: 'light-390', mockup: 'lessons-390.html', width: 390, theme: 'light' },
]

/** Draws the built page in the state the mockup draws: the repo chip pressed, then the hovered row at 1440 or the open card at 390. */
async function asDrawn(page: Page, width: number): Promise<void> {
  await page.waitForSelector('[data-testid="v2-lesson"]', { timeout: 15_000 })
  await page.getByRole('button', { name: 'DOCKETSHIP/DOCKETSHIP', exact: true }).click()
  await page.mouse.move(0, 0)
  if (width === 390) await page.locator('[data-id="L-8"] button[aria-expanded]').click()
  if (width === 1440) await page.locator('[data-id="L-25"]').hover({ position: { x: 20, y: 20 } })
  else await page.mouse.move(0, 0)
  await page.evaluate('document.activeElement instanceof HTMLElement && document.activeElement.blur()')
}

/** Strings as long as the live hub's: long repo names, a proposed lesson's thread id, a backfilled cross-repo lesson, three-figure counts. */
const LONG = 'example-organization-with-a-long-name/example-service-with-a-long-repository-name'
const LIVE: PageLesson[] = [
  pageLesson(1204, { repo: LONG, state: 'proposed', seen: 12, title: 'a proposed lesson whose title runs far past the width of any row on any screen the page is drawn on, so it has to be cut', source: { thread: 'dk.c3Rvcnk6ZG9ja2V0c2hpcC9kb2NrZXRzaGlwIzUwODI.3898f71a-f0da-4bdf-ae30-f10ae56daa16' } }),
  pageLesson(1205, { repo: '*', helped: 148, harmed: 12, title: 'x'.repeat(200), source: { file: '~/.claude/a-long-directory-name/another-long-directory-name/MISTAKES.md' } }),
  pageLesson(1206, { repo: LONG, helped: 148, distinctStories: 40, title: 'a promotable lesson of the long repository' }),
]

describe.skipIf(!runnable)('/v2/lessons against the approved mockup (docketship#5082)', () => {
  it.skipIf(!hasMockups).each(VARIANTS)('$name differs in under 1% of the pixels below the header, with the panel box within 1px', async ({ name, mockup, width, theme }) => {
    const drawn = await open(`/mockup/${mockup}`, width, theme)
    const built = await open('/v2/lessons', width, theme)
    try {
      await asDrawn(built.page, width)
      const status = await boxOf(drawn.page, '.status')
      const panel = await boxOf(drawn.page, 'section.panel')
      // The header is shorter than the mockup's; the page is nudged by the difference so both status lines start on the same pixel.
      const nudge = status[1] - (await boxOf(built.page, '[data-testid="v2-status"]'))[1]
      await built.page.evaluate(`document.querySelector('.v2-root').style.marginTop = '${nudge}px'`)
      // The shell's build badge (`#picker-source`, fixed to the window's corner) is no part of the design.
      await built.page.evaluate(`document.getElementById('picker-source').style.display = 'none'`)
      const mine = await boxOf(built.page, '[data-testid="v2-lessons"]')
      const bottom = Math.ceil(panel[1] + panel[3])
      const clip = { x: 0, y: Math.floor(status[1]), width, height: bottom - Math.floor(status[1]) }
      // Room under the panel on both pages, so a taller render still clips and the box check below reports it.
      await built.page.evaluate(`document.body.style.minHeight = '${bottom + 200}px'`)
      const shot = (page: Page): Promise<Buffer> => page.screenshot({ fullPage: true, clip })
      const [expected, actual] = [await shot(drawn.page), await shot(built.page)]
      const diff = await pixelDiff(browser, actual, expected)
      const out = process.env.V2_SHOTS
      if (out !== undefined) {
        mkdirSync(out, { recursive: true })
        writeFileSync(join(out, `${name}-mockup.png`), expected)
        writeFileSync(join(out, `${name}-page.png`), actual)
        writeFileSync(join(out, `${name}-diff.png`), diff.marked)
        await built.page.screenshot({ path: join(out, `${name}-full.png`), fullPage: true })
        console.log(name, JSON.stringify({ ratio: diff.ratio, mockupPanel: panel, pagePanel: mine }))
      }
      expect(diff.ratio).toBeLessThan(0.01)
      mine.forEach((value, i) => expect(Math.abs(value - panel[i]!), `panel box ${['x', 'y', 'width', 'height'][i]}: page ${value}, mockup ${panel[i]}`).toBeLessThanOrEqual(1))
      expect(await built.page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(width)
    } finally {
      await drawn.close()
      await built.close()
    }
  }, 90_000)

  it.each([1440, 1024, 768, 390])('at %ipx keeps live-length strings on their lines, with no sideways scroll', async (width) => {
    const { page, close } = await open('/v2/lessons', width, 'light', LIVE)
    try {
      await page.waitForSelector('[data-testid="v2-lesson"]', { timeout: 15_000 })
      expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(width)
      const heights = await page.locator('[data-testid="v2-lesson"]').evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)))
      expect(new Set(heights).size, `row heights ${heights.join(', ')}`).toBe(1)
      // A fixed-height row hides a wrapped cell, so each evidence figure is held to one line too.
      const figures = await page.locator('[title^="Evidence for"]').evaluateAll((els) => els.map((el) => el.getClientRects().length === 0 ? 0 : Math.round(el.getBoundingClientRect().height)))
      expect(figures.filter((height) => height > 20), `evidence heights ${figures.join(', ')}`).toEqual([])
      const banner = await boxOf(page, '[role="banner"]')
      expect(banner[3], 'the header stays on one row').toBeLessThanOrEqual(60)
      const out = process.env.V2_SHOTS
      if (out !== undefined) await page.screenshot({ path: join(out, `live-${width}.png`), fullPage: true })
    } finally {
      await close()
    }
  }, 60_000)
})
