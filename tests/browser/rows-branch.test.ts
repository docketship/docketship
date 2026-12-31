// docketship#425: a pushed branch with no PR is a row on the /rows page in real Chromium. Mounts the preview harness with its `#branch` fixture row;
// a machine without Chromium skips the file. With DOCKETSHIP_SHOTS_DIR set, the test also writes the rows with and without the branch row as PNGs (a PR's before and after screenshots).
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import type { Browser, Page } from 'playwright-core'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromiumInstalled } from '../helpers/browser-harness.js'

const root = fileURLToPath(new URL('../..', import.meta.url))
const runnable = await chromiumInstalled()
const shots = process.env.DOCKETSHIP_SHOTS_DIR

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

/** The harness page at `hash`, 1280px wide, once its rows are on screen. */
async function open(hash: string): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('https://rows.test/', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: html }))
  await page.goto(`https://rows.test/${hash}`)
  await page.waitForSelector('[data-testid="v2-row"]').catch((e: unknown) => {
    throw new Error(`no rows rendered; page errors: ${errors.join(' | ').slice(0, 500)}`, { cause: e })
  })
  return page
}

/** The branch row sits in Waiting on others, which the default NEEDS ME view leaves out; the chip turns that view off and the section scrolls into view. */
async function showWaiting(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'NEEDS ME' }).click()
  await page.getByText('Waiting on others').first().scrollIntoViewIfNeeded()
}

describe.skipIf(!runnable)('/rows with a pushed branch that has no PR (#425)', () => {
  it('shows the branch row with its author, commit count and last push, and an Open branch link to the branch on GitHub', async () => {
    const page = await open('#branch')
    try {
      await showWaiting(page)
      const row = page.locator('[data-testid="v2-row"]', { hasText: 'study/six-folders' })
      expect(await row.count()).toBe(1)
      // The page splits a label into its first word (the state cell, whose title keeps the whole label) and the rest (the note under the title).
      expect(await row.locator('[data-cell="state"]').getAttribute('title')).toBe('Branch with no PR: reviewer-one, 94 commits, last push 2026-11-20')
      expect(await row.locator('[data-testid="v2-row-note"]').innerText()).toBe('with no PR: reviewer-one, 94 commits, last push 2026-11-20')
      const link = row.locator('a', { hasText: 'Open branch' })
      expect(await link.count()).toBeGreaterThan(0)
      expect(await link.first().getAttribute('href')).toMatch(/\/hub\/tree\/study\/six-folders$/)
      if (shots !== undefined) await page.screenshot({ path: `${shots}/after-rows.png` })
    } finally {
      await page.close()
    }
  })

  it('shows no branch row without the fixture row', async () => {
    const page = await open('')
    try {
      await showWaiting(page)
      expect(await page.locator('[data-testid="v2-row"]', { hasText: 'Branch with no PR' }).count()).toBe(0)
      if (shots !== undefined) await page.screenshot({ path: `${shots}/before-rows.png` })
    } finally {
      await page.close()
    }
  })
})
