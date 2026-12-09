import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'vite'
import { beforeEach, describe, expect, it } from 'vitest'
import { resolvePagePaths } from '../../src/cli.js'
import { tmpDir } from '../helpers/tmp.js'

const root = fileURLToPath(new URL('../..', import.meta.url))

// A fresh directory per test, never the real `dist/page` (a `build()` called
// in-process from a test must not overwrite the package's own production
// bundle; `vite.config.ts` also pins production JSX regardless of the
// caller's NODE_ENV, but building elsewhere is the second, independent
// guard against a test clobbering `dist/`). Mirrors the real
// `dist/cli.js` + `dist/page/page.js` layout: `outDir` is a `page`
// subdirectory of `tempRoot`, so a fabricated `cli.js` at `tempRoot`
// exercises `resolvePagePaths`'s real `./page/page.js`-relative-to-`cli.js`
// logic.
let tempRoot: string
let outDir: string
beforeEach(async () => {
  tempRoot = tmpDir('picker-page-bundle-')
  outDir = join(tempRoot, 'page')
})

describe('page bundle', () => {
  it('builds a page.js and page.css that do not inline the old hand-written CSS, and ships production JSX', async () => {
    await build({ root, configFile: `${root}/vite.config.ts`, mode: 'production', build: { outDir, emptyOutDir: true } })

    const jsPath = join(outDir, 'page.js')
    const cssPath = join(outDir, 'page.css')
    expect(existsSync(jsPath)).toBe(true)
    expect(existsSync(cssPath)).toBe(true)

    const css = await readFile(cssPath, 'utf8')
    // Tailwind's preflight resets UA defaults the old hand-written CSS was
    // written against (`html{line-height:1.5}`, `button,input,select,...
    // {font:inherit;...}`), inflating row/button heights ~2.4px and
    // shifting the header chips down (James, measured in a real browser at
    // 1280px: row 41.39px vs the old page's 39px, button 25.39px vs 23px).
    // `styles.css` imports Tailwind's no-preflight form (theme + utilities
    // layers only) specifically to avoid this.
    expect(css).not.toMatch(/line-height:\s*1\.5/)
    expect(css).not.toMatch(/button,\s*input,\s*select/)

    const js = await readFile(jsPath, 'utf8')
    // `box-sizing:border-box` is a literal string from `src/page/html.ts`'s
    // hand-written CSS; its absence here proves the bundle came from the
    // Tailwind/Vite pipeline (task 3's styles.css), not the old stylesheet.
    expect(js).not.toContain('box-sizing:border-box')

    // Lib-mode IIFE builds do not replace `process.env.NODE_ENV` on their
    // own; without a `define`, the bundle keeps raw `process.env.NODE_ENV`
    // reads (throwing `process is not defined` in a browser with no
    // polyfill) and ships React's development build instead of production.
    expect(js).not.toContain('process.env.NODE_ENV')
    expect(js).not.toContain('react.development')
    expect(js).not.toMatch(/development build/i)

    // A dev-JSX bundle calls `jsxDEV` (from `react/jsx-dev-runtime`), which
    // does not exist on the production `react/jsx-runtime` this bundle
    // actually ships (`process.env.NODE_ENV` forced to `'production'`
    // above); a live browser throws `(0, b.jsxDEV) is not a function` on a
    // blank page when this regresses.
    expect(js).not.toContain('jsxDEV')
  })

  it('resolves the served script/style paths cli.ts computes to files that exist after the build', async () => {
    await build({ root, configFile: `${root}/vite.config.ts`, mode: 'production', build: { outDir, emptyOutDir: true } })

    // `resolvePagePaths` is a pure path computation relative to `dist/cli.js`'s
    // URL at runtime; a fabricated sibling `cli.js` URL next to this
    // temp-built `page.js`/`page.css` exercises the same relative-path logic
    // `cli.ts` uses in production, without depending on (or writing into)
    // the package's real `dist/`.
    const fakeCliUrl = pathToFileURL(join(tempRoot, 'cli.js'))
    const { pageScriptPath, pageStylePath } = resolvePagePaths(fakeCliUrl)

    expect(pageScriptPath).toBe(join(outDir, 'page.js'))
    expect(pageStylePath).toBe(join(outDir, 'page.css'))
    expect(existsSync(pageScriptPath)).toBe(true)
    expect(existsSync(pageStylePath)).toBe(true)
  })
})
