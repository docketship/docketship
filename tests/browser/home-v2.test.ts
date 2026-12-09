// docketship#5163 (reqts/home-hierarchy.md, "Layout"): the /v2 home in real Chromium with a full page of data. The page is the vite build of `src/page/main.tsx`;
// every request it makes is a route stub, and requests off the test origin (the web fonts) are refused. A machine without Chromium skips the file.
import type { Browser, Page, Route } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { layoutCss } from '../../src/page/layout-css.js'
import { pageHtml } from '../../src/page/html.js'
import { themeCss } from '../../src/page/theme-css.js'
import { fullPage } from '../helpers/home-v2-page.js'
import { chromiumInstalled, buildPageBundle } from '../helpers/browser-harness.js'

const ORIGIN = 'https://home-v2.test'

const runnable = await chromiumInstalled()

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

const json = (route: Route, body: unknown, status = 200): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
const asset = (route: Route, body: string, contentType: string): Promise<void> => route.fulfill({ status: 200, contentType, body })

async function open(width: number, height: number, { stalled = true }: { stalled?: boolean } = {}): Promise<{ page: Page; close: () => Promise<void> }> {
  const data = fullPage(Date.now(), { stalled })
  const context = await browser.newContext({ viewport: { width, height }, timezoneId: 'UTC' })
  const page = await context.newPage()
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== ORIGIN) return route.abort()
    const path = url.pathname
    if (path === '/v2') return asset(route, pageHtml(null, null, 'home-v2-test', undefined, null, false, 'same-origin'), 'text/html; charset=utf-8')
    if (path === '/page.js') return asset(route, pageJs, 'text/javascript; charset=utf-8')
    if (path === '/page.css') return asset(route, pageCss, 'text/css; charset=utf-8')
    if (path === '/layout.css') return asset(route, layoutCss(), 'text/css; charset=utf-8')
    if (path === '/theme.css') return asset(route, themeCss(), 'text/css; charset=utf-8')
    if (path === '/api/env') return json(route, data.env)
    if (path === '/api/runway') return json(route, data.runway)
    if (path === '/api/scorecard') return json(route, { rows: data.scorecard })
    if (path === '/api/merge-lane') return json(route, { workspace: null, repos: [], lanes: [] })
    if (path === '/api/limits') return json(route, { effective: { autostartPausedAt: null, totalAutostartsPerHour: 5 }, usage: { startsThisHour: 1, running: 3 } })
    if (path === '/api/frame/supply') return json(route, { queue: 12 })
    if (path === '/api/autostart-repos') return json(route, { repos: [{ repo: data.repo }] })
    if (path === `/api/order/${encodeURIComponent(data.repo)}`) return json(route, data.order)
    if (path === '/api/rows') return json(route, { data: url.searchParams.get('section') === 'needs-you' ? data.attention : data.rows })
    if (path === '/api/bugs') return json(route, { listed: [], hidden: 0, found: 0, fixed: 0 })
    return json(route, { message: `home-v2 test stub: no ${route.request().method()} ${path}` }, 404)
  })
  await page.goto(`${ORIGIN}/v2`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector(stalled ? '[data-testid="v2-stalled-row"]' : '[data-testid="v2-stalled"]', { timeout: 15_000 })
  await page.waitForSelector('[data-testid="v2-needs-you"] .v2-heat', { timeout: 15_000 })
  await page.waitForSelector('[data-testid="v2-capacity"] [role="button"]', { timeout: 15_000 })
  await page.waitForTimeout(500)
  return { page, close: () => context.close() }
}

const boxes = (page: Page): Promise<Record<string, { top: number; bottom: number; height: number }>> =>
  page.evaluate(() =>
    Object.fromEntries(
      ['status', 'fleet', 'capacity', 'finishing', 'moving', 'stalled', 'needs-you', 'by-repo'].map((id) => {
        const r = document.querySelector(`[data-testid="v2-${id}"]`)!.getBoundingClientRect()
        return [id, { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) }]
      }),
    ),
  )

describe.skipIf(!runnable)('the /v2 home in Chromium (docketship#5163)', () => {
  it('at 1440×900 fits the status line and the six panels with no scrolling, with Stalled, Needs you and Finishing ending on one line', async () => {
    const { page, close } = await open(1440, 900)
    const at = await boxes(page)
    for (const id of ['status', 'fleet', 'capacity', 'finishing', 'moving', 'stalled', 'needs-you']) expect(at[id]!.bottom, id).toBeLessThanOrEqual(900)
    expect(Math.abs(at.stalled!.height - at['needs-you']!.height)).toBeLessThanOrEqual(1)
    expect(Math.abs(at.finishing!.bottom - at['needs-you']!.bottom)).toBeLessThanOrEqual(1)
    expect(at['by-repo']!.top).toBeGreaterThanOrEqual(Math.max(at.stalled!.bottom, at['needs-you']!.bottom, at.finishing!.bottom))
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1440)
    // docketship#5174: the list is closed here, and its `+N MORE` is a button that stays inside the Stalled panel.
    expect(await page.locator('[data-testid="v2-stalled"] button[aria-expanded="false"]').count()).toBe(1)
    expect(await page.locator('[data-testid="v2-stalled"] a', { hasText: 'MORE' }).count()).toBe(0)
    await close()
  }, 90_000)

  it('a press on +N MORE lists every stalled row in the panel and stays on /v2 (docketship#5174)', async () => {
    const { page, close } = await open(1440, 900)
    const shown = (): Promise<number> => page.locator('[data-testid="v2-stalled"] [data-testid="v2-stalled-row"]').count()
    const before = await shown()
    await page.locator('[data-testid="v2-stalled"] button[aria-expanded="false"]').click()
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="v2-stalled"] [data-testid="v2-stalled-row"]').length > n, before)
    expect(await shown()).toBeGreaterThan(before)
    expect(new URL(page.url()).pathname).toBe('/v2')
    await close()
  }, 90_000)

  it('with no stalled rows at 1440×900 the Stalled panel prints its empty line, matches Needs you in height and keeps By repo below it (docketship#5601)', async () => {
    const { page, close } = await open(1440, 900, { stalled: false })
    await page.waitForFunction(() => document.querySelector('[data-testid="v2-stalled"]')?.textContent?.includes('No stalled epics'), undefined, { timeout: 15_000 })
    expect(await page.locator('[data-testid="v2-stalled"] [data-testid="v2-stalled-row"]').count()).toBe(0)
    const at = await boxes(page)
    expect(Math.abs(at.stalled!.height - at['needs-you']!.height)).toBeLessThanOrEqual(1)
    expect(at['by-repo']!.top).toBeGreaterThanOrEqual(Math.max(at.stalled!.bottom, at['needs-you']!.bottom, at.finishing!.bottom))
    await close()
  }, 90_000)

  it('at 390px nothing scrolls sideways', async () => {
    const { page, close } = await open(390, 844)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    await close()
  }, 90_000)

  it('at 390px with no stalled rows nothing scrolls sideways (docketship#5601)', async () => {
    const { page, close } = await open(390, 844, { stalled: false })
    await page.waitForFunction(() => document.querySelector('[data-testid="v2-stalled"]')?.textContent?.includes('No stalled epics'), undefined, { timeout: 15_000 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    await close()
  }, 90_000)
})
