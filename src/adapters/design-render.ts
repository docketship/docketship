// docketship#2758: the browser half of `docketship design render`. One headless Chromium draws every shot. No server listens and no hub answers:
// the page's own requests (`/page.js`, `/api/rows`, the socket.io handshake, `/frame.json`) are answered by Playwright's route stubs from the scene's data.
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, BrowserContext, Page, Request, Route } from 'playwright-core'
import { z } from 'zod'
import type { Renderer } from '../cli/commands/design-cli.js'
import { RenderSetupError, type FrameLayoutScene, type FrameScene, type PickerScene, type Shot } from '../core/design-scenes.js'
import { frameLayoutHtml } from '../core/frame-layout-mockup.js'
import { COLUMN_ORDER_KEY } from '../page/column-order.js'
import { layoutCss } from '../page/layout-css.js'
import { pageHtml } from '../page/html.js'
import { themeCss } from '../page/theme-css.js'
import { errorMessage } from '../util/errors.js'

/** https, so the page runs in a secure context (`crypto.randomUUID`, which a press needs, exists only there). No server answers: every request is a route stub. */
const ORIGIN = 'https://design.test'
const BUILD_ID = 'design-render'
const WAIT_MS = 15_000
const POLL_MS = 50
/** After the rows show, the page gets this long to apply the state its first frames carry (the health banners, the summary line). */
const SETTLE_MS = 400
/** `main.ts` polls `/frame.json` every 15 s; the stale shot advances the page's clock by this much. */
const FRAME_POLL_MS = 15_000
const FONT_CSS_ORIGIN = 'https://fonts.googleapis.com'
const FONT_FILE_ORIGIN = 'https://fonts.gstatic.com'
/** `tests/fixtures/design/fonts/manifest.json`: each stylesheet URL the pages link, and the snapshot file that answers it. */
const FontManifest = z.object({ stylesheets: z.record(z.string(), z.string()) })

interface RenderPaths {
  pageScriptPath: string
  pageStylePath: string
  /** The frame bundle: `index.html` and `assets/`. */
  frameDir: string
  /** docketship#5325: the Google Fonts snapshot (`manifest.json`, the stylesheets and their woff2 files) the shots draw with; `pnpm design:fonts` writes it. */
  fontsDir: string
}

/** The built page and frame bundle beside the bundle entry (`dist/cli.js`), and the fixtures in the checkout above it. */
export function renderPaths(entryUrl: string | URL): RenderPaths & { fixturesDir: string } {
  const at = (path: string): string => fileURLToPath(new URL(path, entryUrl))
  return { pageScriptPath: at('./page/page.js'), pageStylePath: at('./page/page.css'), frameDir: at('./frame/'), fontsDir: at('../tests/fixtures/design/fonts/'), fixturesDir: at('../tests/fixtures/design/') }
}

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' }
const typeOf = (path: string): string => TYPES[path.slice(path.lastIndexOf('.'))] ?? 'application/octet-stream'

const json = (route: Route, body: unknown, status = 200): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
const text = (route: Route, body: string | Buffer, contentType: string): Promise<void> => route.fulfill({ status: 200, contentType, body })

/** The engine.io handshake and the socket.io connect packet, so the page's live socket reports `connect` and reads its snapshot over the stubbed REST routes. */
async function stubSocket(page: Page): Promise<void> {
  await page.routeWebSocket(/socket\.io/, (ws) => {
    ws.send('0{"sid":"design-render","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}')
    ws.onMessage((packet) => {
      if (typeof packet === 'string' && packet.startsWith('40')) ws.send('40{"sid":"design-render-1"}')
    })
  })
}

/**
 * docketship#5547: the page's requests that have gone out and not yet been answered. A shot taken while one is open lacks what its answer draws (a banner, a count),
 * so a loaded runner that answers late drew a different picture than a quiet one. A call a scene holds forever (`pending`) is named in `ignore` and never counted.
 */
function trackRequests(page: Page, ignore: readonly string[]): { idle: () => Promise<void> } {
  const open = new Set<Request>()
  page.on('request', (request) => {
    if (!ignore.includes(new URL(request.url()).pathname)) open.add(request)
  })
  const answered = (request: Request): void => void open.delete(request)
  page.on('requestfinished', answered)
  page.on('requestfailed', answered)
  /** Two animation frames: the page has committed and painted what the last answer changed. */
  const painted = (): Promise<void> => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  return {
    idle: async () => {
      // An answer can start another request, so the check repeats until a paint passes with none open.
      for (let waited = 0; ; ) {
        while (open.size > 0) {
          if (waited >= WAIT_MS) throw new Error(`design render: ${open.size} request(s) never answered: ${[...open].map((request) => request.url()).join(', ')}`)
          await page.waitForTimeout(POLL_MS)
          waited += POLL_MS
        }
        await painted()
        if (open.size === 0) return
      }
    },
  }
}

/** docketship#5416: a source scene's call never fulfills (the shot's page close ends it), or answers with the error status. */
async function answerSource(route: Route, name: string, answer: 'pending' | number | undefined, body: unknown): Promise<void> {
  if (answer === undefined) return json(route, body)
  if (answer === 'pending') return
  return json(route, { message: `design render: ${name} answered ${answer}` }, answer)
}

async function shootPicker(page: Page, shot: Shot, scene: PickerScene, paths: RenderPaths): Promise<void> {
  const { rows, health } = scene.payload
  const sources = scene.sources ?? {}
  await page.clock.setFixedTime(new Date(scene.now))
  await stubSocket(page)
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url())
    const method = route.request().method()
    if (method === 'GET' && url.pathname === '/rows') return text(route, pageHtml(null, null, BUILD_ID, undefined, null, false, 'same-origin'), TYPES['.html'] ?? '')
    if (method === 'GET' && url.pathname === '/page.js') return text(route, await readFile(paths.pageScriptPath), TYPES['.js'] ?? '')
    if (method === 'GET' && url.pathname === '/page.css') return text(route, await readFile(paths.pageStylePath), TYPES['.css'] ?? '')
    if (method === 'GET' && url.pathname === '/layout.css') return text(route, layoutCss(), TYPES['.css'] ?? '')
    if (method === 'GET' && url.pathname === '/theme.css') return text(route, themeCss(), TYPES['.css'] ?? '')
    if (method === 'GET' && url.pathname === '/api/rows') return answerSource(route, 'rows', sources.rows, { total: rows.length, data: rows })
    if (method === 'GET' && url.pathname === '/api/system/health') return answerSource(route, 'health', sources.health, health)
    if (method === 'GET' && url.pathname === '/api/views') return json(route, { views: [] })
    const press = scene.press
    if (method === 'POST' && press !== undefined && decodeURIComponent(url.pathname) === `/api/rows/${press.row}:${press.op}`) return json(route, { message: press.message }, press.status)
    // Every other call (prefs, seen marks, presence, the build poll) answers 404: the page keeps its defaults, and nothing here reaches a real service.
    return json(route, { message: `design render stub: no ${method} ${url.pathname}` }, 404)
  })
  // docketship#2919: a scene with a saved column order starts the page with it, as a viewer's earlier drag would have.
  if (scene.columnOrder !== undefined) await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [COLUMN_ORDER_KEY, JSON.stringify(scene.columnOrder)] as const)
  // docketship#2957: `/` is the section-card home; the row table the scenes draw lives at `/rows`.
  // docketship#5416: the page loads rows and health together (`src/page/hub-reads.ts`), so a held read leaves `#app` empty and a failed read draws no rows.
  // A shot with a held read waits for every held call to go out; one with only failed reads waits for `#app` to fill. A request can go out before `goto`
  // returns, so the listeners start first, and each gets a catch so a failed `goto` leaves no unhandled rejection.
  const held = (['rows', 'health'] as const).filter((name) => sources[name] === 'pending')
  const heldPaths = held.map((name) => (name === 'rows' ? '/api/rows' : '/api/system/health'))
  const requests = trackRequests(page, heldPaths)
  const asked = heldPaths.map((path) => {
    const request = page.waitForRequest((r) => new URL(r.url()).pathname === path, { timeout: WAIT_MS })
    request.catch(() => undefined)
    return request
  })
  await page.goto(`${ORIGIN}/rows`, { waitUntil: 'domcontentloaded' })
  if (asked.length > 0) await Promise.all(asked)
  else if (sources.rows !== undefined || sources.health !== undefined) await page.waitForFunction(() => (document.getElementById('app')?.textContent ?? '') !== '', undefined, { timeout: WAIT_MS })
  else {
    if (rows.length > 0) await page.waitForSelector('[data-testid="v2-row"]', { timeout: WAIT_MS })
    // The stream is live once the stubbed snapshot lands; until then the page says it is reconnecting.
    await page.waitForFunction(() => document.getElementById('app')?.textContent !== '' && !document.body.textContent?.includes('Reconnecting to the hub'), undefined, { timeout: WAIT_MS })
  }
  if (scene.press !== undefined) {
    await page.locator(`[data-testid="v2-row"][data-key="${scene.press.row}"] [data-cell="actions"] [data-op="${scene.press.op}"]`).click({ timeout: WAIT_MS })
    await page.waitForSelector('[data-testid="v2-toast"][role="alert"]', { timeout: WAIT_MS })
  }
  await requests.idle()
  await page.waitForTimeout(SETTLE_MS)
  await fontsLoaded(page)
  void shot
}

/**
 * The v2 frame adds its Google Fonts stylesheet after the first render (`useFonts` in `src/page/v2/frame.tsx`), and `display=swap` draws the fallback font until the faces arrive.
 * A shot taken on a fixed delay caught either font, so two runs of one scene differed under load. The shot waits for that stylesheet and for every pending face.
 */
async function fontsLoaded(page: Page): Promise<void> {
  await page.waitForFunction(() => [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href^="https://fonts.googleapis.com/"]')].every((link) => link.sheet !== null), undefined, { timeout: WAIT_MS })
  await page.evaluate(async () => { await document.fonts.ready })
}

async function shootFrame(page: Page, shot: Shot, scene: FrameScene, paths: RenderPaths): Promise<void> {
  let failPolls = false
  // The page's timers run on a clock the shot advances by hand, so "updated N s ago" and the stale mark read the same numbers each run.
  await page.clock.install({ time: new Date(scene.now) })
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/frame.json') return failPolls ? json(route, { error: 'no frame yet' }, 503) : json(route, scene.frame)
    if (url.pathname === '/version') return json(route, { bundle: 'shot' })
    const file = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '').replace(/^b\/shot\//, 'assets/')
    const path = join(paths.frameDir, file)
    if (!path.startsWith(paths.frameDir) || !existsSync(path)) return route.fulfill({ status: 404, body: 'not found' })
    return text(route, await readFile(path), typeOf(path))
  })
  await page.goto(`${ORIGIN}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => (document.getElementById('app')?.children.length ?? 0) > 0, undefined, { timeout: WAIT_MS })
  if (shot.frameState === 'stale') {
    failPolls = true
    await page.clock.runFor(FRAME_POLL_MS)
    await page.waitForSelector('.stale', { timeout: WAIT_MS })
  }
  await page.waitForTimeout(SETTLE_MS)
}

/**
 * docketship#5325: Google Fonts answered one stylesheet with a static woff2 on one run and an `l/font?kit=` file on the next, so one scene drew different glyph pixels.
 * Every shot reads its fonts from the snapshot instead. Returns the font URLs the snapshot lacks; the shot fails naming them.
 */
async function serveFonts(context: BrowserContext, fontsDir: string, stylesheets: Readonly<Record<string, string>>): Promise<string[]> {
  const missing: string[] = []
  const serve = async (route: Route, file: string | undefined, contentType: string): Promise<void> => {
    const path = file === undefined ? undefined : join(fontsDir, file)
    if (path === undefined || !path.startsWith(fontsDir) || !existsSync(path)) {
      missing.push(route.request().url())
      return route.fulfill({ status: 404, body: 'not in the font snapshot' })
    }
    return text(route, await readFile(path), contentType)
  }
  await context.route(`${FONT_CSS_ORIGIN}/**`, (route) => serve(route, stylesheets[route.request().url()], TYPES['.css'] ?? ''))
  await context.route(`${FONT_FILE_ORIGIN}/**`, (route) => {
    const name = /^\/design-render\/([\w-]+\.woff2)$/.exec(new URL(route.request().url()).pathname)?.[1]
    return serve(route, name, 'font/woff2')
  })
  return missing
}

/** docketship#3323: a layout mockup is one static document. No route stub and no clock: the page makes no request and runs no script. */
async function shootFrameLayout(page: Page, scene: FrameLayoutScene): Promise<void> {
  await page.setContent(frameLayoutHtml(scene), { waitUntil: 'load', timeout: WAIT_MS })
}

/** Opens Chromium. A missing build is a `RenderSetupError` with exit 2, a missing browser one with exit 1. */
export function createRendererOpener(paths: RenderPaths): () => Promise<Renderer> {
  return async () => {
    for (const [file, what] of [[paths.pageScriptPath, 'the picker page'], [join(paths.frameDir, 'index.html'), 'the frame bundle']] as const) {
      if (!existsSync(file)) throw new RenderSetupError(`${file} is missing (${what} is not built): run pnpm build`, 2)
    }
    const manifestPath = join(paths.fontsDir, 'manifest.json')
    if (!existsSync(manifestPath)) throw new RenderSetupError(`${manifestPath} is missing (the font snapshot): run pnpm design:fonts`, 2)
    const { stylesheets } = FontManifest.parse(JSON.parse(await readFile(manifestPath, 'utf8')))
    const { chromium } = await import('playwright-core')
    let browser: Browser
    try {
      // docketship#5547: a page whose data arrived 100 ms after its first paint drew 21 edge pixels of the filter input's translucent border one colour level off from a page
      // that painted once (3x14 pixels at 56,169 in picker-empty-1440x900). With partial raster off, both draw the same bytes.
      browser = await chromium.launch({ headless: true, args: ['--disable-partial-raster'] })
    } catch (error) {
      const missing = error instanceof Error && /Executable doesn't exist/.test(error.message)
      throw new RenderSetupError(`Chromium did not start: ${errorMessage(error)}${missing ? '\nChromium is missing: run `pnpm exec playwright-core install chromium`' : ''}`, 1)
    }
    return {
      shoot: async (shot) => {
        const context: BrowserContext = await browser.newContext({ viewport: { width: shot.width, height: shot.height }, timezoneId: 'UTC', locale: 'en-US', deviceScaleFactor: 1, colorScheme: 'dark' })
        try {
          const missingFonts = await serveFonts(context, paths.fontsDir, stylesheets)
          const page = await context.newPage()
          if (shot.scene.kind === 'picker') await shootPicker(page, shot, shot.scene, paths)
          else if (shot.scene.kind === 'frame-layout') await shootFrameLayout(page, shot.scene)
          else await shootFrame(page, shot, shot.scene, paths)
          const png = await page.screenshot({ type: 'png' })
          if (missingFonts.length > 0) throw new Error(`the font snapshot has no file for ${missingFonts.join(', ')}: run pnpm design:fonts`)
          return png
        } finally {
          await context.close()
        }
      },
      close: () => browser.close(),
    }
  }
}
