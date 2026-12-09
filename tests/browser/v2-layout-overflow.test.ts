// docketship#5471: the /v2 Rows page at 1024 and 390 px in real Chromium. The FlowBoard keeps 112 px columns, the row menu stays inside the window, the page never scrolls sideways.
// `V2_SHOTS_DIR=<dir>` also writes a screenshot of each case. A machine without Chromium skips the file.
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import type { Browser, Page } from 'playwright-core'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromiumInstalled } from '../helpers/browser-harness.js'

const root = fileURLToPath(new URL('../..', import.meta.url))
const runnable = await chromiumInstalled()
const shots = process.env.V2_SHOTS_DIR

let browser: Browser
let html = ''

beforeAll(async () => {
  if (!runnable) return
  // Vitest sets NODE_ENV=test, and plugin-react then emits `jsxDEV` calls that the production React bundle lacks (see vite.config.ts).
  const nodeEnv = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  const result = await build({
    root,
    configFile: false,
    logLevel: 'warn',
    plugins: [react()],
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: { write: false, lib: { entry: fileURLToPath(new URL('../fixtures/rows-preview/preview.tsx', import.meta.url)), formats: ['iife'], name: 'V2RowsPreview', fileName: () => 'v2.js', cssFileName: 'v2' } },
  }).finally(() => {
    process.env.NODE_ENV = nodeEnv
  })
  let js = ''
  let css = ''
  for (const output of (Array.isArray(result) ? result : [result]).flatMap((r) => ('output' in r ? r.output : []))) {
    if (output.type === 'chunk') js += output.code
    else if (typeof output.source === 'string' && output.fileName.endsWith('.css')) css += output.source
  }
  html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0}${css}</style></head><body><div id="app"></div><script>${js.replace(/<\/script/gi, '<\\/script')}</script></body></html>`
  browser = await (await import('playwright-core')).chromium.launch()
}, 180_000)

afterAll(async () => {
  await browser?.close()
})

async function open(width: number, hash: string, ready = '[data-testid="v2-row"]'): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height: 900 } })
  await page.route('https://rows.test/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: html }))
  await page.goto(`https://rows.test/${hash}`)
  await page.waitForSelector(ready)
  return page
}
async function shot(page: Page, name: string): Promise<void> {
  if (shots === undefined) return
  mkdirSync(shots, { recursive: true })
  await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true })
}

describe.skipIf(!runnable)('Rows layout in Chromium (docketship#5471)', () => {
  it('keeps the title wide and the page from scrolling sideways at 1024 px', async () => {
    const page = await open(1024, '')
    try {
      const m = await page.evaluate(() => {
        const title = document.querySelector('[data-testid="v2-row-title"]')!.getBoundingClientRect().width
        return { title, pageOver: document.documentElement.scrollWidth - window.innerWidth }
      })
      await shot(page, 'rows-1024')
      expect(m.title).toBeGreaterThan(200)
      expect(m.pageOver).toBeLessThanOrEqual(0)
    } finally {
      await page.close()
    }
  })

  it.each([1024, 1440])('gives each FlowBoard column at least 112 px at %i px and keeps the page from scrolling sideways', async (width) => {
    const page = await open(width, '#flow', 'text=BOARD')
    try {
      await page.getByText('BOARD', { exact: true }).click()
      await page.waitForSelector('.v2-fboard')
      const m = await page.evaluate(() => {
        const board = document.querySelector('.v2-fboard') as HTMLElement
        return { cols: [...board.children].map((c) => c.getBoundingClientRect().width), scrolls: board.scrollWidth > board.clientWidth, overflowX: getComputedStyle(board).overflowX, pageOver: document.documentElement.scrollWidth - window.innerWidth }
      })
      await shot(page, `flow-${width}`)
      expect(Math.min(...m.cols)).toBeGreaterThanOrEqual(111)
      expect(m.overflowX).toBe('auto')
      expect(m.pageOver).toBeLessThanOrEqual(0)
    } finally {
      await page.close()
    }
  })

  it('keeps the row menu inside a 390 px window', async () => {
    const page = await open(390, '')
    try {
      // A phone row with no primary action puts the ⋯ at the left edge of its third line, where a menu anchored to the ⋯'s right edge hangs off the screen.
      await page.addStyleTag({ content: '[data-cell="actions"] > :not(:last-child) { display: none !important; }' })
      const buttons = page.locator('button[aria-label="More actions"]')
      const n = await buttons.count()
      for (let i = 0; i < n; i += 1) {
        await buttons.nth(i).click()
        const box = await page.locator('[role="menu"]').boundingBox()
        expect(box, `menu ${i}`).not.toBeNull()
        expect(box!.x).toBeGreaterThanOrEqual(0)
        expect(box!.x + box!.width).toBeLessThanOrEqual(390)
        if (i === 0) await shot(page, 'row-menu-390')
        await page.keyboard.press('Escape')
      }
      expect(n).toBeGreaterThan(0)
    } finally {
      await page.close()
    }
  })
})
