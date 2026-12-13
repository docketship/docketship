// docketship#58: Needs You in real Chromium with three cards stopped by a since-fixed hub 403. One "Restart 3 threads" button sits above them; pressing it replies to each thread.
// `NEEDS_SHOTS_DIR=<dir>` also writes a screenshot of each width. A machine without Chromium skips the file.
import type { Browser, Page, Route } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { layoutCss } from '../../src/page/layout-css.js'
import { pageHtml } from '../../src/page/html.js'
import { themeCss } from '../../src/page/theme-css.js'
import { chromiumInstalled, buildPageBundle } from '../helpers/browser-harness.js'

const ORIGIN = 'https://needs-stale.test'
const runnable = await chromiumInstalled()
const shots = process.env.NEEDS_SHOTS_DIR

let browser: Browser
let pageJs = ''
let pageCss = ''

beforeAll(async () => {
  if (!runnable) return
  ;({ js: pageJs, css: pageCss } = await buildPageBundle())
  browser = await (await import('playwright-core')).chromium.launch()
}, 180_000)

afterAll(async () => {
  await browser?.close()
})

const json = (route: Route, body: unknown): Promise<void> => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
const asset = (route: Route, body: string, contentType: string): Promise<void> => route.fulfill({ status: 200, contentType, body })

const staleRow = (n: number) => ({
  key: `story:acme/app#${n}`, repo: 'acme/app', kind: 'story', title: `Story ${n}`, url: `https://github.com/acme/app/issues/${n}`, threadUrl: null, updatedAt: '2026-12-12T20:00:00Z',
  presentation: {
    section: 'needs-you', need: 'fix', label: 'Stopped by a hub fault fixed on 2026-12-12', primary: 'reply', staleFault: { id: 'hub-403', fixedAt: '2026-12-12T23:31:31Z' },
    actions: [{ op: 'open' }, { op: 'reply' }],
  },
})

async function openNeeds(width: number, presses: Array<{ path: string; body: string }>): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: true })
  await context.clock.setFixedTime(new Date('2026-12-13T12:00:00Z'))
  const page = await context.newPage()
  await page.route(`${ORIGIN}/**`, (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/needs') return asset(route, pageHtml(null, null, 'needs-test', undefined, null, false, 'same-origin'), 'text/html; charset=utf-8')
    if (path === '/page.js') return asset(route, pageJs, 'text/javascript; charset=utf-8')
    if (path === '/page.css') return asset(route, pageCss, 'text/css; charset=utf-8')
    if (path === '/layout.css') return asset(route, layoutCss(), 'text/css; charset=utf-8')
    if (path === '/theme.css') return asset(route, themeCss(), 'text/css; charset=utf-8')
    if (path === '/api/rows') return json(route, { data: [1, 2, 3].map(staleRow) })
    if (path === '/api/autostart-repos') return json(route, { repos: [] })
    if (path.startsWith('/api/rows/') && route.request().method() === 'POST') { presses.push({ path, body: route.request().postData() ?? '' }); return json(route, { ok: true }) }
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"message":"needs test stub: no route"}' })
  })
  await page.goto(`${ORIGIN}/needs`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-testid="v2-restart-stale"]', { timeout: 15_000 })
  return { page, close: () => context.close() }
}

describe.skipIf(!runnable)('the Restart bar for stale hub-403 cards in Chromium (docketship#58)', () => {
  for (const width of [390, 1280]) {
    it(`at ${width}px shows one Restart 3 threads button, nothing scrolls sideways, and the press replies to each thread`, async () => {
      const presses: Array<{ path: string; body: string }> = []
      const { page, close } = await openNeeds(width, presses)
      const buttons = page.getByRole('button', { name: 'Restart 3 threads' })
      expect(await buttons.count()).toBe(1)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
      if (shots !== undefined) await page.screenshot({ path: `${shots}/after-${width}.png`, fullPage: true })
      await buttons.click()
      await page.waitForFunction(() => document.querySelector('[data-testid="v2-note"]')?.textContent?.includes('Restarted 3 threads') === true, undefined, { timeout: 15_000 })
      expect(presses.map((p) => decodeURIComponent(p.path))).toEqual(['story:acme/app#1', 'story:acme/app#2', 'story:acme/app#3'].map((k) => expect.stringContaining(k)))
      await close()
    }, 60_000)
  }
})
