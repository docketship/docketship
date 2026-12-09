// FRAME-4 (#1470): writes the dashboard bundle `docketship frame` serves (src/frame/serve.ts reads `<outDir>/frame/`): `index.html` plus
// `assets/app.js` and `assets/app.css`. The target is Chrome 44, the frame's WebView. esbuild accepts CSS Grid, `var(--x)` and flex `gap`
// at that target, so the page's sources avoid them and tests/integration/frame-bundle.test.ts greps the output for them.
import { copyFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const PAGE_DIR = fileURLToPath(new URL('./page/', import.meta.url))
const TARGET = 'chrome44'

/** Replaces `<outDir>/frame/` with a fresh bundle, so a file deleted from src/frame/page/ leaves the output too. */
export async function buildFrameBundle(outDir: string): Promise<void> {
  const frameDir = join(outDir, 'frame')
  const assetsDir = join(frameDir, 'assets')
  rmSync(frameDir, { recursive: true, force: true })
  mkdirSync(assetsDir, { recursive: true })
  const shared = { outdir: assetsDir, bundle: true, minify: true, target: TARGET, legalComments: 'none', logLevel: 'warning' } as const
  await Promise.all([
    build({ ...shared, entryPoints: { app: join(PAGE_DIR, 'main.ts') }, format: 'iife', outExtension: { '.js': '.js' } }),
    build({ ...shared, entryPoints: { app: join(PAGE_DIR, 'app.css') } }),
  ])
  copyFileSync(join(PAGE_DIR, 'index.html'), join(frameDir, 'index.html'))
}
