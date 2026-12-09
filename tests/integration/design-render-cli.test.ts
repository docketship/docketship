// docketship#2758: `docketship design render` through the real renderer: Chromium draws the built picker page and frame bundle from the fixtures in tests/fixtures/design/.
// The test needs an installed Chromium (`pnpm exec playwright-core install chromium`); without it it skips, as the tests that need plutil do.
// docketship#4989: it builds its own page and frame bundle into a temp directory. `npm pack` in tests/unit/package-manifest.test.ts runs `pnpm build`
// through prepack, which deletes and rewrites <repo>/dist/ while other files run; a render reading dist/ then waited 15 s for a file that was gone and exited 1.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createRendererOpener, renderPaths } from '../../src/adapters/design-render.ts'
import { designMain } from '../../src/cli/commands/design-cli.ts'
import { parseScene } from '../../src/core/design-scenes.ts'
import { frameLayoutHtml } from '../../src/core/frame-layout-mockup.ts'
import { buildFrameBundle } from '../../src/frame/build-bundle.ts'
import { tmpDir } from '../helpers/tmp.ts'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const { fixturesDir, fontsDir } = renderPaths(new URL('../../dist/cli.js', import.meta.url))
const ready = existsSync(chromium.executablePath())
/** The page and frame bundle this file builds for itself; no other test's build writes here. */
let bundle: Omit<ReturnType<typeof renderPaths>, 'fixturesDir'>

/** The width and height in a PNG's IHDR chunk. */
const sizeOf = (file: string): string => {
  const png = readFileSync(file)
  expect(png.subarray(1, 4).toString('latin1')).toBe('PNG')
  return `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`
}

let dir: string
let out: string[]
let err: string[]
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'design-render-int-'))
  if (!ready) return
  const built = tmpDir('design-render-bundle-')
  await Promise.all([
    build({ root: repo, configFile: join(repo, 'vite.config.ts'), mode: 'production', logLevel: 'warn', build: { outDir: join(built, 'page'), emptyOutDir: true } }),
    buildFrameBundle(built),
  ])
  bundle = { pageScriptPath: join(built, 'page', 'page.js'), pageStylePath: join(built, 'page', 'page.css'), frameDir: join(built, 'frame') + sep, fontsDir }
}, 180_000)
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const render = async (target: string, only: string): Promise<number> => {
  out = []
  err = []
  return designMain(['render', '--out', target, '--only', only], { out: (l) => out.push(l), err: (l) => err.push(l) }, { render: { fixturesDir, openRenderer: createRendererOpener(bundle) } })
}

/** Renders and fails with the command's exit code and stderr when it exits non-zero; an exit-code assertion alone hides why (#4989). */
const rendered = async (target: string, only: string): Promise<void> => {
  const code = await render(target, only)
  if (code !== 0) throw new Error(`design render --only ${only} exited ${code}:\n${err.join('\n')}`)
}

/**
 * docketship#5547: holds every answer to a request under /api/ for `ms`, so the page paints before its data arrives, as it does when a loaded CI runner is slow to answer.
 * The renderer's own route stubs run inside the held handler, so the page sees a slow server and nothing else changes.
 */
const holdApiAnswers = (ms: number) => {
  const launch = chromium.launch.bind(chromium)
  return vi.spyOn(chromium, 'launch').mockImplementation(async (options) => {
    const browser = await launch(options)
    const newContext = browser.newContext.bind(browser)
    vi.spyOn(browser, 'newContext').mockImplementation(async (contextOptions) => {
      const context = await newContext(contextOptions)
      const newPage = context.newPage.bind(context)
      vi.spyOn(context, 'newPage').mockImplementation(async () => {
        const page = await newPage()
        const route = page.route.bind(page)
        vi.spyOn(page, 'route').mockImplementation((url, handler, routeOptions) =>
          route(url, async (stubbed, request) => {
            if (new URL(request.url()).pathname.startsWith('/api/')) await new Promise((resolve) => setTimeout(resolve, ms))
            return handler(stubbed, request)
          }, routeOptions),
        )
        return page
      })
      return context
    })
    return browser
  })
}

describe.skipIf(!ready)('design render in Chromium', () => {
  // docketship#4989: a render that exits non-zero puts its stderr in the test failure, so a red run under load says why.
  it('fails a render call with the command\'s stderr in the failure message', async () => {
    await expect(rendered(dir, 'no-such-shot')).rejects.toThrow(/exited 2[\s\S]*no shot starts with "no-such-shot"/)
  })

  // docketship#4989: tests/unit/package-manifest.test.ts runs `npm pack`, whose prepack `pnpm build` deletes and rewrites <repo>/dist/ while this file renders.
  it('serves Chromium a bundle outside the checkout\'s dist/, which another test file\'s build rewrites mid-run', () => {
    expect(Object.values(bundle).filter((path) => path.startsWith(join(repo, 'dist') + sep))).toEqual([])
  })

  it('writes the picker at phone and desktop size and the frame at the wall size', async () => {
    await rendered(dir, 'picker-typical')
    await rendered(dir, 'frame-live')
    expect(err).toEqual([])
    expect(readdirSync(dir).sort()).toEqual(['frame-live-1280x800.png', 'picker-typical-1440x900.png', 'picker-typical-390x844.png'])
    expect(sizeOf(join(dir, 'picker-typical-390x844.png'))).toBe('390x844')
    expect(sizeOf(join(dir, 'picker-typical-1440x900.png'))).toBe('1440x900')
    expect(sizeOf(join(dir, 'frame-live-1280x800.png'))).toBe('1280x800')
  }, 60_000)

  it('draws the same bytes on a second run, so a judge scores the same state each time', async () => {
    const again = mkdtempSync(join(tmpdir(), 'design-render-int-'))
    try {
      await rendered(dir, 'picker-empty')
      await rendered(again, 'picker-empty')
      for (const name of readdirSync(again)) expect(readFileSync(join(again, name)).equals(readFileSync(join(dir, name)))).toBe(true)
    } finally {
      rmSync(again, { recursive: true, force: true })
    }
  }, 60_000)

  // docketship#5547: two ways a slow server changed the picture. At 100 ms the desktop image differed in 21 edge pixels of the filter input's border, one colour level apart
  // (fixed by launching Chromium with `--disable-partial-raster`). At 300 ms the shot was taken while a request was still open and lacked the banner its answer draws
  // (6.8% of the phone image; fixed by waiting for open requests). One scene must draw the same bytes whenever the page's answers arrive.
  it.each([100, 300])('draws the same bytes when the page\'s /api answers arrive %i ms late', async (ms) => {
    const baseline = mkdtempSync(join(tmpdir(), 'design-render-int-'))
    const late = mkdtempSync(join(tmpdir(), 'design-render-int-'))
    try {
      await rendered(baseline, 'picker-empty')
      const spy = holdApiAnswers(ms)
      try {
        await rendered(late, 'picker-empty')
      } finally {
        spy.mockRestore()
      }
      expect(readdirSync(late).sort()).toEqual(readdirSync(baseline).sort())
      for (const name of readdirSync(baseline)) expect(readFileSync(join(late, name)).equals(readFileSync(join(baseline, name))), `${name} at ${ms} ms`).toBe(true)
    } finally {
      rmSync(baseline, { recursive: true, force: true })
      rmSync(late, { recursive: true, force: true })
    }
  }, 60_000)

  // docketship#5325: Google Fonts answered one stylesheet with a static woff2 on one run and an `l/font?kit=` file on the next, and the glyphs drew different pixels.
  // The renderer serves fonts from tests/fixtures/design/fonts/; every request the page makes stays on stubbed hosts.
  it('serves every request from its stubs and fetches no font from the live font service', async () => {
    // A route stub's response has no server address; a response from the network has one.
    const fromNetwork: Promise<string | null>[] = []
    const launch = chromium.launch.bind(chromium)
    const spy = vi.spyOn(chromium, 'launch').mockImplementation(async (options) => {
      const browser = await launch(options)
      const newContext = browser.newContext.bind(browser)
      vi.spyOn(browser, 'newContext').mockImplementation(async (contextOptions) => {
        const context = await newContext(contextOptions)
        context.on('requestfinished', (request) => fromNetwork.push(request.response().then(async (response) => (await response?.serverAddr()) ? request.url() : null)))
        return context
      })
      return browser
    })
    try {
      await rendered(dir, 'picker-empty')
      await rendered(dir, 'frame-live')
    } finally {
      spy.mockRestore()
    }
    expect(fromNetwork.length).toBeGreaterThan(0)
    expect((await Promise.all(fromNetwork)).filter((url) => url !== null)).toEqual([])
  }, 60_000)

  it('draws the stale frame differently from the live frame, and the failed press as a banner the page shows', async () => {
    await rendered(dir, 'frame')
    expect(readFileSync(join(dir, 'frame-live-1280x800.png')).equals(readFileSync(join(dir, 'frame-stale-1280x800.png')))).toBe(false)
    // The renderer waits for the error toast (`[role="alert"]`) after the press, so a shot that exists proves the banner showed; a failed press would have exited 1.
    await rendered(dir, 'picker-error-390')
    expect(existsSync(join(dir, 'picker-error-390x844.png'))).toBe(true)
  }, 90_000)
})

// docketship#3323: the three frame layout mockups. They draw from the fixtures alone, so they need no built bundle, only Chromium.
const VARIANTS = [['calm', 'Healthy and moving'], ['busy', 'Needs you'], ['alert', 'Stopped']] as const
const ZONES = ['band', 'machines', 'needs', 'pace', 'runway', 'controls']

describe.skipIf(!ready)('design render --only frame-layout', () => {
  it('writes the three mockup PNGs at 1280x800 and prints their paths', async () => {
    const target = mkdtempSync(join(tmpdir(), 'design-render-layout-'))
    try {
      await rendered(target, 'frame-layout')
      expect(err).toEqual([])
      const names = ['frame-layout-alert-1280x800.png', 'frame-layout-busy-1280x800.png', 'frame-layout-calm-1280x800.png']
      expect(out).toEqual(names.map((name) => join(target, name)))
      for (const name of names) expect(sizeOf(join(target, name))).toBe('1280x800')
    } finally {
      rmSync(target, { recursive: true, force: true })
    }
  }, 60_000)
})

describe.skipIf(!ready)('the frame layout mockups in Chromium', () => {
  it.each(VARIANTS)('%s shows the six zones and the band "%s", and every box has at least 5 px of padding on each side', async (variant, band) => {
    const scene = parseScene(`frame-layout-${variant}`, readFileSync(join(fixturesDir, `frame-layout-${variant}.json`), 'utf8'))
    if (scene.kind !== 'frame-layout') throw new Error('not a frame-layout scene')
    const browser = await chromium.launch({ headless: true })
    try {
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage()
      await page.setContent(frameLayoutHtml(scene))
      expect(await page.locator('[data-zone]').evaluateAll((els) => els.map((el) => el.getAttribute('data-zone')))).toEqual(ZONES)
      expect(await page.locator('[data-zone="band"]').innerText()).toContain(band)
      const boxes = await page.locator('[data-box]').evaluateAll((els) =>
        els.map((el) => {
          const s = getComputedStyle(el)
          return { id: el.getAttribute('data-box') ?? '', pad: [s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft].map((v) => parseFloat(v)) }
        }),
      )
      expect(boxes.length).toBeGreaterThan(ZONES.length)
      for (const box of boxes) expect(Math.min(...box.pad), `box ${box.id}`).toBeGreaterThanOrEqual(5)
      expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight && document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    } finally {
      await browser.close()
    }
  }, 60_000)
})
