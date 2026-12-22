// reqts/frame-loader.md: the built loader in Chromium against the real frame server, over builds written the way the updater writes them. The browser's clock is moved by hand.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { buildFrameBundle } from '../../src/frame/build-bundle.js'
import type { Frame } from '../../src/frame/build-frame.js'
import { createFrameApp } from '../../src/frame/serve.js'
import { chromiumInstalled } from '../helpers/browser-harness.js'
import { tmpDir } from '../helpers/tmp.js'

const TOKEN = 'kiosk-token-0123456789'
const scene = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'design', 'frame-busy.json'), 'utf8')) as { frame: Frame }

describe.skipIf(!(await chromiumInstalled()))('the frame loader in a browser', () => {
  let browser: Browser
  let built = ''
  const pages: Page[] = []
  beforeAll(async () => {
    built = tmpDir('frame-loader-built-')
    await buildFrameBundle(built)
    browser = await (await import('playwright-core')).chromium.launch()
  }, 60_000)
  afterEach(async () => { for (const page of pages.splice(0)) await page.context().close() })
  afterAll(async () => { await browser?.close() })

  async function wall() {
    const root = tmpDir('frame-loader-')
    const assetsDir = join(root, 'dist')
    mkdirSync(join(assetsDir, 'assets'), { recursive: true })
    const read = (file: string): string => readFileSync(join(built, 'frame', file), 'utf8')
    const js = read('assets/app.js')
    const deploy = (script: string): void => writeFileSync(join(assetsDir, 'assets/app.js'), script)
    writeFileSync(join(assetsDir, 'index.html'), read('index.html'))
    writeFileSync(join(assetsDir, 'assets/app.css'), read('assets/app.css'))
    deploy(js)
    const app = createFrameApp({ latest: () => scene.frame, assetsDir, keepDir: join(root, 'keep'), token: TOKEN, now: () => Date.now() })
    const net = { up: true }
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    pages.push(page)
    await page.clock.install({ time: new Date(scene.frame.asOf) })
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url())
      if (url.hostname !== 'frame.test' || !net.up) return route.abort()
      const res = await app.request(url.pathname, { method: route.request().method(), headers: { cookie: `docketship-frame=${TOKEN}` } })
      return route.fulfill({ status: res.status, contentType: res.headers.get('content-type') ?? 'text/plain', body: Buffer.from(await res.arrayBuffer()) })
    })
    await page.goto('http://frame.test/')
    const mark = (): Promise<string> => page.evaluate(() => (document.querySelector('[data-card=today]') === null ? 'blank' : (document.body.getAttribute('data-build') ?? 'first')))
    /** Moves the page's clock in steps, so each reload gets its own turn. */
    const pass = async (ms: number): Promise<void> => { for (let t = 0; t < ms; t += 1000) { await page.clock.runFor(1000); await page.waitForTimeout(8) } }
    return { page, net, js, deploy, mark, pass, tagged: (name: string) => `document.body.setAttribute('data-build','${name}');${js}` }
  }

  it('draws the page, then a new build by itself', async () => {
    const w = await wall()
    await expect.poll(w.mark).toBe('first')
    w.deploy(w.tagged('second'))
    await w.pass(16_000)
    await expect.poll(w.mark).toBe('second')
  }, 30_000)

  it('goes back to the last good build when a new one crashes, then takes the fix', async () => {
    const w = await wall()
    await expect.poll(w.mark).toBe('first')
    w.deploy('throw new Error("broken build")')
    await w.pass(16_000)
    await expect.poll(w.mark).toBe('blank')
    await w.pass(31_000)
    await expect.poll(w.mark).toBe('first')
    w.deploy(w.tagged('fixed'))
    await w.pass(16_000)
    await expect.poll(w.mark).toBe('fixed')
  }, 30_000)

  it('keeps the page up while the server is away and carries on after', async () => {
    const w = await wall()
    await expect.poll(w.mark).toBe('first')
    w.net.up = false
    await w.pass(40_000)
    expect(await w.mark()).toBe('first')
    w.net.up = true
    w.deploy(w.tagged('second'))
    await w.pass(16_000)
    await expect.poll(w.mark).toBe('second')
  }, 30_000)
})
