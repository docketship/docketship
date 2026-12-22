// docketship#333: /setup at 390 px in real Chromium. The page header keeps the three Theme buttons on screen and the page never scrolls sideways.
// `V2_SHOTS_DIR=<dir>` also writes a screenshot. A machine without Chromium skips the file.
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import type { Browser } from 'playwright-core'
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
    build: { write: false, lib: { entry: fileURLToPath(new URL('../fixtures/setup-preview/preview.tsx', import.meta.url)), formats: ['iife'], name: 'SetupPreview', fileName: () => 'setup.js', cssFileName: 'setup' } },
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

describe.skipIf(!runnable)('/setup layout in Chromium at 390 px (docketship#333)', () => {
  it('keeps the page from scrolling sideways and the three Theme buttons inside the viewport', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } })
    await page.route('https://setup.test/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: html }))
    try {
      await page.goto('https://setup.test/setup')
      await page.waitForSelector('.v2s-theme button')
      if (shots !== undefined) {
        mkdirSync(shots, { recursive: true })
        await page.screenshot({ path: `${shots}/setup-390.png`, fullPage: true })
      }
      const m = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        buttons: [...document.querySelectorAll('.v2s-theme button')].map((b) => {
          const r = b.getBoundingClientRect()
          return { left: r.left, right: r.right }
        }),
      }))
      expect(m.scrollWidth).toBe(m.clientWidth)
      expect(m.buttons).toHaveLength(3)
      for (const b of m.buttons) {
        expect(b.left).toBeGreaterThanOrEqual(0)
        expect(b.right).toBeLessThanOrEqual(m.clientWidth)
      }
    } finally {
      await page.close()
    }
  })
})
