// FRAME-4 (#1470): writes the dashboard bundle `docketship frame` serves (src/frame/serve.ts reads `<outDir>/frame/`): `index.html` with the
// loader inside it (reqts/frame-loader.md), plus `assets/app.js` and `assets/app.css`. The target is Chrome 44, the frame's WebView. esbuild accepts CSS Grid, `var(--x)` and flex `gap`
// at that target, so the page's sources avoid them and tests/integration/frame-bundle.test.ts greps the output for them.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const PAGE_DIR = fileURLToPath(new URL('./page/', import.meta.url))
const TARGET = 'chrome44'

const LOADER_SLOT = '/* loader */'
const OPTIONS = { bundle: true, minify: true, target: TARGET, legalComments: 'none', logLevel: 'warning', write: false } as const

const textOf = async (pageDir: string, entry: string, format?: 'iife'): Promise<string> => (await build({ ...OPTIONS, entryPoints: [join(pageDir, entry)], ...(format === undefined ? {} : { format }) })).outputFiles.map((f) => f.text).join('')

/** The page's script and stylesheet, built from the sources in `pageDir`. */
export async function buildFramePage(pageDir: string = PAGE_DIR): Promise<{ js: string; css: string }> {
  const [js, css] = await Promise.all([textOf(pageDir, 'main.ts', 'iife'), textOf(pageDir, 'app.css')])
  return { js, css }
}

/** Replaces `<outDir>/frame/` with a fresh bundle, so a file deleted from src/frame/page/ leaves the output too. */
export async function buildFrameBundle(outDir: string): Promise<void> {
  const frameDir = join(outDir, 'frame')
  const assetsDir = join(frameDir, 'assets')
  const [page, loader] = await Promise.all([buildFramePage(), textOf(PAGE_DIR, 'loader-main.ts', 'iife')])
  const [before, after] = readFileSync(join(PAGE_DIR, 'index.html'), 'utf8').split(LOADER_SLOT)
  if (after === undefined) throw new Error(`src/frame/page/index.html has no ${LOADER_SLOT} for the loader`)
  rmSync(frameDir, { recursive: true, force: true })
  mkdirSync(assetsDir, { recursive: true })
  writeFileSync(join(assetsDir, 'app.js'), page.js)
  writeFileSync(join(assetsDir, 'app.css'), page.css)
  writeFileSync(join(frameDir, 'index.html'), `${before}${loader.trim()}${after}`)
}
