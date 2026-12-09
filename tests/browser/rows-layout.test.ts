// The /rows row grid in real Chromium. Its fixed columns take 536px, so a panel narrower than that squeezes the title to nothing and wraps the
// column heads down over the first row (seen at a 1066px window, beside the 340px side panels). Mounts the preview harness's fixture rows; a machine without Chromium skips the file.
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import type { Browser } from 'playwright-core'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromiumInstalled } from '../helpers/browser-harness.js'

const root = fileURLToPath(new URL('../..', import.meta.url))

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

async function measure(width: number): Promise<{ headOverlap: number; title: number }> {
  const page = await browser.newPage({ viewport: { width, height: 900 } })
  try {
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('https://rows.test/', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: html }))
    await page.goto('https://rows.test/')
    await page.waitForSelector('[data-testid="v2-row"]').catch((e: unknown) => {
      throw new Error(`no rows rendered; page errors: ${errors.join(' | ').slice(0, 500)}`, { cause: e })
    })
    return await page.evaluate(() => {
      const heads = [...(document.querySelector('.v2-rows-head')?.children ?? [])]
      const row = document.querySelector('[data-testid="v2-row"]')
      if (row === null || heads.length === 0) throw new Error('no row or no column heads')
      return {
        headOverlap: Math.max(...heads.map((h) => h.getBoundingClientRect().bottom)) - row.getBoundingClientRect().top,
        title: row.children[1]?.getBoundingClientRect().width ?? 0,
      }
    })
  } finally {
    await page.close()
  }
}

describe.skipIf(!runnable)('/rows row grid', () => {
  it.each([720, 768, 1024, 1066, 1280, 1439, 1440])('keeps the column heads above the first row at %ipx', async (width) => {
    expect((await measure(width)).headOverlap).toBeLessThanOrEqual(0)
  })

  it.each([1024, 1066, 1280, 1439, 1440])('leaves the title at least 300px at %ipx', async (width) => {
    expect((await measure(width)).title).toBeGreaterThanOrEqual(300)
  })
})
