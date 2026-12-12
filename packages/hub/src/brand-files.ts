// The icons, web manifest and link-preview image the hub serves; `src/page/brand-head.ts` links them. Spec: reqts/brand-meta.md.
import { BRAND_BINARIES, FAVICON_SVG } from '../../../src/page/brand-assets.ts'
import { BRAND_DARK, BRAND_DESCRIPTION, BRAND_NAME } from '../../../src/page/brand-head.ts'

const icon = (src: string, sizes: string, purpose: 'any' | 'maskable') => ({ src, sizes, type: 'image/png', purpose })

const MANIFEST = JSON.stringify({
  name: BRAND_NAME,
  short_name: BRAND_NAME,
  description: BRAND_DESCRIPTION,
  id: '/',
  start_url: '/',
  display: 'standalone',
  background_color: BRAND_DARK,
  theme_color: BRAND_DARK,
  icons: [icon('/icon-192.png', '192x192', 'any'), icon('/icon-512.png', '512x512', 'any'), icon('/icon-maskable-512.png', '512x512', 'maskable')],
})

const text = (type: string, body: string) => [type, Buffer.from(body)] as const

const FILES: ReadonlyMap<string, readonly [type: string, body: Buffer]> = new Map([
  ['/favicon.svg', text('image/svg+xml', FAVICON_SVG)],
  ['/site.webmanifest', text('application/manifest+json', MANIFEST)],
  ...Object.entries(BRAND_BINARIES).map(([path, base64]) => [path, [path.endsWith('.ico') ? 'image/x-icon' : 'image/png', Buffer.from(base64, 'base64')] as const] as const),
])

/** The brand file at `path`, or undefined when `path` names none. */
export const brandFile = (path: string): { type: string; body: Buffer } | undefined => {
  const found = FILES.get(path)
  return found === undefined ? undefined : { type: found[0], body: found[1] }
}
