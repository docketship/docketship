// docketship#4098 (reqts/agent-scorecard.md, "Each repo has a drill-down with a 14-day trend"): the v2 `/scorecard?repo=` drill-down in real Chromium. The page is the vite build of `src/page/main.tsx`;
// every request it makes is a route stub, so no hub, `gh` or T3 runs. Like tests/browser/home.test.ts, a machine without Chromium skips it and CI runs it.
import type { Browser, Page, Route } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ScorecardDay, ScorecardEvent } from '../../src/core/scorecard.js'
import { layoutCss } from '../../src/page/layout-css.js'
import { pageHtml } from '../../src/page/html.js'
import { themeCss } from '../../src/page/theme-css.js'
import { chromiumInstalled, buildPageBundle } from '../helpers/browser-harness.js'

const ORIGIN = 'https://scorecard.test'
const REPO = 'example-org-with-a-long-name/example-service-with-a-long-repository-name'
const NOW = '2026-11-24T12:00:00.000Z'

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

const day = (ago: number): string => new Date(Date.parse(NOW) - ago * 86_400_000).toISOString().slice(0, 10)
const row = (ago: number, metric: ScorecardDay['metric'], hits: number, total: number, sumMs = 0): ScorecardDay => ({ repo: REPO, day: day(ago), metric, hits, total, sumMs })
const event = (ago: number, number: number, hit: boolean, title: string, detail: string): ScorecardEvent => ({
  repo: REPO, day: day(ago), metric: 'fix-first-try', number, title, detail, hit, sumMs: 0, url: `https://github.com/${REPO}/pull/${number}`,
})

const rows: ScorecardDay[] = [
  row(14, 'fix-first-try', 74, 100),
  row(3, 'fix-first-try', 2, 6), row(0, 'fix-first-try', 7, 12),
  row(3, 'hands-off-merge', 91, 100), row(0, 'hands-off-merge', 15, 16),
  row(3, 'answer-time', 0, 10, 10 * 52 * 60_000), row(0, 'answer-time', 0, 6, 6 * 38 * 60_000),
  row(3, 'merge-reverted', 1, 40), row(0, 'merge-reverted', 0, 31),
]
const events: ScorecardEvent[] = [
  event(0, 4062, true, 'onboard update hands the service-file rewrite to the new binary', 'Fix 1, green'),
  event(0, 4059, true, 'Run card shows Run this, then Send output', 'Fix 1, green'),
  event(0, 4053, false, 'hub launchd job sets MallocSpaceEfficient=1', 'rerun or Fix 2'),
  event(0, 4044, false, 'done-check holds an item as its last 40 lines', 'rerun or Fix 2'),
  event(0, 4040, true, 'a fifth event of today', 'Fix 1, green'),
  event(3, 4011, false, 'the lowest day has this one', 'closed unmerged'),
  event(3, 4010, true, 'and this one', 'Fix 1, green'),
]

const json = (route: Route, body: unknown, status = 200): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
const asset = (route: Route, body: string, contentType: string): Promise<void> => route.fulfill({ status: 200, contentType, body })

/** Opens the drill-down of `REPO` at `width` px wide; the stubbed hub answers `GET /api/scorecard` with the rows and events above. */
async function openDrill(width: number): Promise<{ page: Page; requests: string[]; close: () => Promise<void> }> {
  const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width < 900 })
  await context.clock.setFixedTime(new Date(NOW))
  const page = await context.newPage()
  const requests: string[] = []
  await page.route(`${ORIGIN}/**`, (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/scorecard') return asset(route, pageHtml(null, null, 'scorecard-test', undefined, null, false, 'same-origin'), 'text/html; charset=utf-8')
    if (url.pathname === '/page.js') return asset(route, pageJs, 'text/javascript; charset=utf-8')
    if (url.pathname === '/page.css') return asset(route, pageCss, 'text/css; charset=utf-8')
    if (url.pathname === '/layout.css') return asset(route, layoutCss(), 'text/css; charset=utf-8')
    if (url.pathname === '/theme.css') return asset(route, themeCss(), 'text/css; charset=utf-8')
    if (url.pathname === '/api/scorecard') {
      requests.push(url.search)
      return json(route, { rows, events })
    }
    return json(route, { message: `scorecard test stub: no ${route.request().method()} ${url.pathname}` }, 404)
  })
  await page.goto(`${ORIGIN}/scorecard?repo=${encodeURIComponent(REPO)}`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-testid="v2-scorecard-card"]', { timeout: 15_000 })
  return { page, requests, close: () => context.close() }
}

const bars = '[data-testid="v2-scorecard-bar"]'
const eventsPanel = '[data-testid="v2-scorecard-events"]'
const noSidewaysScroll = (page: Page, width: number): Promise<boolean> => page.evaluate((w) => document.documentElement.scrollWidth <= w, width)

describe.skipIf(!runnable)('the v2 scorecard drill-down in Chromium (#4098)', () => {
  it('at 390px draws a card of 14 bars per rate and the events behind the first slipping rate, with no sideways scroll', async () => {
    const { page, requests, close } = await openDrill(390)
    expect(requests).toEqual([`?repo=${encodeURIComponent(REPO)}&days=15&events=true`])
    expect(await page.locator('[data-testid="v2-scorecard-card"]').count()).toBe(4)
    expect(await page.locator(`[data-metric="fix-first-try"] ${bars}`).count()).toBe(14)
    expect(await page.locator('[data-metric="fix-first-try"]').getAttribute('data-state')).toBe('slipping')
    expect(((await page.locator(eventsPanel).textContent()) ?? '')).toContain("EVENTS BEHIND TODAY'S FIX NUMBER")
    expect(await noSidewaysScroll(page, 390)).toBe(true)
    expect(await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid^="v2-scorecard-"]:is(section)')].every((card) => card.scrollWidth <= card.clientWidth))).toBe(true)
    await close()
  }, 60_000)

  it('lists the PRs behind a tapped day bar, each linking to GitHub, and four of five of today\'s before "1 more"', async () => {
    const { page, close } = await openDrill(390)
    const items = page.locator('[data-testid="v2-scorecard-event"]')
    expect(await items.count()).toBe(4)
    expect(((await page.locator(`${eventsPanel} button[aria-expanded]`).textContent()) ?? '').trim()).toBe('1 MORE ›')
    expect(await items.first().getAttribute('href')).toBe(`https://github.com/${REPO}/pull/4062`)
    await page.locator(`[data-metric="fix-first-try"] ${bars}`).nth(10).click()
    expect(((await page.locator(eventsPanel).textContent()) ?? '')).toContain("EVENTS BEHIND NOV 21'S FIX NUMBER")
    const hrefs = await items.evaluateAll((els) => els.map((el) => el.getAttribute('href')))
    expect(hrefs).toEqual([`https://github.com/${REPO}/pull/4010`, `https://github.com/${REPO}/pull/4011`])
    expect(await items.evaluateAll((els) => els.every((el) => el.getAttribute('href')?.startsWith('https://github.com/') === true))).toBe(true)
    expect(await noSidewaysScroll(page, 390)).toBe(true)
    await close()
  }, 60_000)

  it('shows all of a day\'s events from "N more", and has no sideways scroll at 1280px', async () => {
    const { page, close } = await openDrill(1280)
    await page.locator(`${eventsPanel} button[aria-expanded]`).click()
    expect(await page.locator('[data-testid="v2-scorecard-event"]').count()).toBe(5)
    expect(await noSidewaysScroll(page, 1280)).toBe(true)
    await close()
  }, 60_000)
})
