// docketship#4102 (reqts/parallel-attempts.md, "The story row shows attempts and a compare view"): the compare table in real Chromium.
// At 1280px the attempts are a table; at 390px each attempt is a stacked card; neither scrolls sideways. The component's markup is rendered on the server
// and set into a bare page with the expand panel's stylesheet, so the file needs no vite build. A machine without Chromium skips it.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Browser, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AttemptRow, Work } from '../../src/core/model.js'
import { AttemptCompare } from '../../src/page/components/attempt-compare.js'
import { chromiumInstalled } from '../helpers/browser-harness.js'

const runnable = await chromiumInstalled()

const ended = (index: number): Work => ({ kind: 'ended', thread: { threadId: `t${index}` }, ending: { kind: 'claims-done' }, draining: false })
const attempt = (index: number, over: Partial<AttemptRow> = {}): AttemptRow => ({
  index, subject: `attempt:o/r#7/a${index}` as AttemptRow['subject'], threadId: `t${index}`, branch: `story/7-x-a${index}`, model: `Model ${index} with a long provider name`, work: ended(index),
  pr: `o/r#${70 + index}`, diff: { additions: 100 + index, deletions: 10 + index, files: 3 + index }, checks: 'success', turns: 20 + index, ...over,
})
const failed = attempt(1, { pr: null, diff: null, checks: null, turns: 0, work: { kind: 'failed', launch: { threadId: 't1', kind: 'start' }, why: 'worktree', at: '2026-11-25T00:00:00.000Z' } })
const attempts = [failed, attempt(2), attempt(3, { checks: 'failure' })]

let browser: Browser
let css = ''
beforeAll(async () => {
  if (!runnable) return
  css = await readFile(fileURLToPath(new URL('../../src/page/expand.css', import.meta.url)), 'utf8')
  browser = await (await import('playwright-core')).chromium.launch()
}, 60_000)
afterAll(async () => {
  await browser?.close()
})

const open = async (width: number, rows: AttemptRow[] = attempts, onKeep?: (index: number) => Promise<unknown>): Promise<Page> => {
  const page = await (await browser.newContext({ viewport: { width, height: 900 } })).newPage()
  const body = renderToStaticMarkup(createElement(AttemptCompare, { attempts: rows, ...(onKeep === undefined ? {} : { onKeep }) }))
  await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;padding:12px;font:14px sans-serif}${css}</style></head><body>${body}</body></html>`)
  return page
}
const noSidewaysScroll = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)

describe.skipIf(!runnable)('the compare view in Chromium', () => {
  it('renders a table of diff size, checks, turns and model at 1280px, the failed attempt last with its failure text', async () => {
    const page = await open(1280)
    expect(await page.locator('table').evaluate((el) => getComputedStyle(el).display)).toBe('table')
    expect(await page.locator('thead th').allTextContents()).toEqual(['Attempt', 'Model', 'Diff', 'Checks', 'Turns'])
    const rows = page.locator('tbody tr')
    expect(await rows.count()).toBe(3)
    expect(await rows.nth(0).locator('td').allTextContents()).toEqual(['a2', 'Model 2 with a long provider name', '+102 -12 · 5 files', 'green', '22'])
    expect(await rows.nth(1).locator('td').allTextContents()).toEqual(['a3', 'Model 3 with a long provider name', '+103 -13 · 6 files', 'red', '23'])
    expect(await rows.nth(2).innerText()).toContain('a1')
    expect(await rows.nth(2).innerText()).toContain('Start failed: worktree')
    expect(await noSidewaysScroll(page)).toBe(true)
  })

  it('stacks one card per attempt at 390px, with no horizontal scroll', async () => {
    const page = await open(390)
    const rows = page.locator('tbody tr')
    expect(await rows.count()).toBe(3)
    const boxes = await rows.evaluateAll((els) => els.map((el) => ({ display: getComputedStyle(el).display, ...el.getBoundingClientRect().toJSON() })))
    for (const box of boxes) expect(box.display).toBe('block')
    expect(new Set(boxes.map((b) => Math.round(b.left))).size).toBe(1)
    expect(new Set(boxes.map((b) => Math.round(b.width))).size).toBe(1)
    expect(boxes[1]!.top).toBeGreaterThanOrEqual(boxes[0]!.bottom)
    expect(boxes[2]!.top).toBeGreaterThanOrEqual(boxes[1]!.bottom)
    expect(await page.locator('thead').evaluate((el) => getComputedStyle(el).display)).toBe('none')
    expect(await rows.nth(0).locator('td').nth(2).evaluate((el) => getComputedStyle(el, '::before').content)).toContain('Diff')
    expect(await rows.nth(2).innerText()).toContain('Start failed: worktree')
    expect(await noSidewaysScroll(page)).toBe(true)
  })

  // docketship#4698: the Keep this one column and the callout fit both layouts without sideways scroll.
  it.each([1280, 390])('lays out the Keep this one buttons and the callout at %ipx with no horizontal scroll', async (width) => {
    const keepable = [failed, attempt(2, { keepable: true }), attempt(3, { checks: 'failure', keepable: true })]
    const page = await open(width, keepable, async () => undefined)
    expect(await page.locator('button[data-op="keep-attempt"]').count()).toBe(2)
    expect(await page.locator('.attempt-compare-callout').innerText()).toBe('Keep this one closes the other PR and settles their threads. Branches stay.')
    expect(await noSidewaysScroll(page)).toBe(true)
  })
})
