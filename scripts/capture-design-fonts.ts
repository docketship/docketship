// docketship#5325: writes the Google Fonts snapshot that `docketship design render` serves in place of the live font service.
// Google answers one stylesheet with different font files from run to run (a static `s/<family>/...woff2` or an `l/font?kit=...` file),
// so a render that fetched fonts live drew different glyph pixels for the same scene. Run `pnpm design:fonts` after a page changes a font URL.
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The stylesheet URLs the page and the frame link: `src/page/html.ts`, `src/page/v2/frame.tsx`, `src/frame/page/main.ts`. */
const STYLESHEETS = [
  'https://fonts.googleapis.com/css2?family=Public+Sans:wght@100;200;300;400;500;600;700;800;900&display=swap',
  'https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600&family=Space+Mono:wght@400;700&display=swap',
  'https://fonts.googleapis.com/css?family=Space+Grotesk:400,500,600,700|Space+Mono:400,700&display=swap',
]
/** Google picks the font format by user agent; a desktop Chrome agent gets woff2, which the renderer's Chromium reads. */
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const FONT_ORIGIN = 'https://fonts.gstatic.com'

const dir = fileURLToPath(new URL('../tests/fixtures/design/fonts/', import.meta.url))
rmSync(dir, { recursive: true, force: true })
mkdirSync(dir, { recursive: true })

async function get(url: string): Promise<Buffer> {
  const response = await fetch(url, { headers: { 'user-agent': USER_AGENT } })
  if (!response.ok) throw new Error(`GET ${url} answered ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

const sheets: Record<string, string> = {}
for (const [index, href] of STYLESHEETS.entries()) {
  let css = (await get(href)).toString('utf8')
  for (const fontUrl of new Set(css.match(/https:\/\/fonts\.gstatic\.com\/[^)\s]+/g) ?? [])) {
    // Each file is named by its URL's hash, so the snapshot holds no query strings and two stylesheets share one file.
    const name = `${createHash('sha256').update(fontUrl).digest('hex').slice(0, 16)}.woff2`
    writeFileSync(join(dir, name), await get(fontUrl))
    css = css.replaceAll(fontUrl, `${FONT_ORIGIN}/design-render/${name}`)
  }
  const file = `sheet-${index}.css`
  writeFileSync(join(dir, file), css)
  sheets[href] = file
}
writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify({ stylesheets: sheets }, null, 2)}\n`)
console.log(`wrote ${Object.keys(sheets).length} stylesheets to ${dir}`)
