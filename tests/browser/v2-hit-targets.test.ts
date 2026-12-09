// docketship#5466 (interface rule 1): a control drawn smaller than 44x44 px takes a press 6 px outside its drawn box, measured in real Chromium on the /v2 Rows
// preview's fixture rows. A machine without Chromium skips the file.
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import type { Browser } from 'playwright-core'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../..', import.meta.url))

const chromiumInstalled = async (): Promise<boolean> => {
  try {
    return existsSync((await import('playwright-core')).chromium.executablePath())
  } catch {
    return false
  }
}
const runnable = await chromiumInstalled()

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


const PROBES: ReadonlyArray<readonly [string, string]> = [
  ['the ⋯ row menu button', 'button[aria-label="More actions"]'],
  ['the repo filter trigger', 'button[aria-label^="Repos:"]'],
  ['the panel Discuss bubble', 'button[aria-label^="Discuss the"]'],
]

describe.skipIf(!runnable)('44x44 px hit areas in Chromium (docketship#5466)', () => {
  async function open(): Promise<import('playwright-core').Page> {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    await page.route('https://rows.test/', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: html }))
    await page.goto('https://rows.test/')
    await page.waitForSelector('[data-testid="v2-row"]')
    return page
  }

  it.each(PROBES)('%s: the element under a point 6 px beyond each drawn edge is the control, and the drawn box stays small', async (_name, selector) => {
    const page = await open()
    try {
      const result = await page.evaluate((sel) => {
        const el = document.querySelector(sel)
        if (el === null) return { missing: true as const }
        const r = el.getBoundingClientRect()
        const hit = (x: number, y: number): boolean => { const t = document.elementFromPoint(x, y); return t !== null && (t === el || el.contains(t)) }
        const cx = r.left + r.width / 2
        const cy = r.top + r.height / 2
        return { missing: false as const, width: r.width, height: r.height, below: hit(cx, r.bottom + 6), above: hit(cx, r.top - 6), right: hit(r.right + 6, cy), left: hit(r.left - 6, cy) }
      }, selector)
      if (result.missing) throw new Error(`no element for ${selector}`)
      // The box is the control's own drawn size: the hit square adds no layout size.
      expect(result.height).toBeLessThan(44)
      expect(result.below).toBe(true)
      expect(result.above).toBe(true)
      if (result.width <= 32) {
        expect(result.right).toBe(true)
        expect(result.left).toBe(true)
      }
    } finally {
      await page.close()
    }
  })

  it('opens the row menu on a real click 6 px to the right of the ⋯ button', async () => {
    const page = await open()
    try {
      const box = await page.locator('button[aria-label="More actions"]').first().boundingBox()
      if (box === null) throw new Error('no ⋯ button')
      expect(box.width).toBeLessThan(32)
      await page.mouse.click(box.x + box.width + 6, box.y + box.height / 2)
      await page.waitForSelector('[role="menu"]', { timeout: 5_000 })
      expect(await page.locator('[role="menu"]').count()).toBe(1)
    } finally {
      await page.close()
    }
  })
})
