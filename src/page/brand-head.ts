// The `<head>` tags every hub page shares: title, description, icons, web manifest and link preview. The files the
// links name come from `brand-assets.ts`. Spec: reqts/brand-meta.md.

export const BRAND_NAME = 'docketship'
/** package.json's `description`. */
export const BRAND_DESCRIPTION = 'Keeps your GitHub work moving with T3 Code threads while you are away'
/** The canvas colors of the default theme (`t3-code` in `core/theme-palettes.ts`). */
const BRAND_LIGHT = '#fcfcfc'
export const BRAND_DARK = '#0a0a0a'
export const BRAND_INK = '#f5f5f5'

const escapeBrand = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** `origin` is `hub.origin`. A link-preview reader needs an absolute image URL, so without it the page names no image. */
export function brandHead(title: string, origin: string | null = null): string {
  const name = escapeBrand(title)
  const preview =
    origin === null
      ? ['<meta name="twitter:card" content="summary">']
      : [
          `<meta property="og:image" content="${escapeBrand(new URL('/og.png', origin).href)}">`,
          '<meta property="og:image:width" content="1200">',
          '<meta property="og:image:height" content="630">',
          `<meta property="og:image:alt" content="${BRAND_NAME} logo">`,
          '<meta name="twitter:card" content="summary_large_image">',
        ]
  return [
    `<title>${name}</title>`,
    `<meta name="description" content="${BRAND_DESCRIPTION}">`,
    `<meta name="application-name" content="${BRAND_NAME}">`,
    `<meta name="apple-mobile-web-app-title" content="${BRAND_NAME}">`,
    `<meta name="theme-color" media="(prefers-color-scheme: light)" content="${BRAND_LIGHT}">`,
    `<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${BRAND_DARK}">`,
    '<link rel="icon" href="/favicon.ico" sizes="32x32">',
    '<link rel="icon" href="/favicon.svg" type="image/svg+xml">',
    '<link rel="apple-touch-icon" href="/apple-touch-icon.png">',
    '<link rel="manifest" href="/site.webmanifest">',
    '<meta property="og:type" content="website">',
    `<meta property="og:site_name" content="${BRAND_NAME}">`,
    `<meta property="og:title" content="${name}">`,
    `<meta property="og:description" content="${BRAND_DESCRIPTION}">`,
    ...preview,
  ].join('\n')
}
