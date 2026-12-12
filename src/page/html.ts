/**
 * The page shell (PICKER-17 task 10). All styling moved out: `layout-css.ts`
 * (task 6) generates the breakpoint CSS served at `/layout.css`; `styles.css` and the
 * per-area files `main.tsx` imports after it (built by Vite/Tailwind) are served at `/page.css`. This module
 * keeps only the title/escape logic and the `<link>`/`<script>` shell.
 *
 * Issue #199: `/theme.css` carries one color rule per T3 theme and appearance; the inline script
 * (`theme-bootstrap.ts`) picks the stored one before first paint. The `<html>` attributes are the
 * T3 Code dark fallback for a visit where that script cannot run. `hostAppearance` is the Mac's own
 * setting (`host-appearance.ts`), sent on loopback visits so T3's headless preview pane follows it;
 * `data-host-appearance` tells `ThemePicker` to keep polling the bridge for it. #162: `defaultTheme` is T3's
 * `defaultTheme` setting; `data-default-theme` hands it to `ThemePicker` as the theme to start from.
 * #396: `synced` is true while a saved T3 theme report exists; `data-t3-synced` lets `ThemePicker` offer it as a Theme entry.
 */
import { ALPHA_VERSION, BUILD_ID, PICKER_VERSION } from '../version.js'
import { brandHead } from './brand-head.js'
import { themeBootstrapScript } from './theme-bootstrap.js'
import { knownThemeId } from '../core/theme-palettes.js'

/** #2113: where the page reads rows from. The bridge writes this into the shell; `readHubConfig` (`hub-reads.ts`) reads it back. */
interface PageHubConfig {
  url: string
  token: string
}
const HUB_CONFIG_ELEMENT_ID = 'picker-hub-config'

/** JSON safe inside a `<script>` element: no `<`, `>`, `&` or line separator can close the element or start markup. */
const scriptJson = (value: unknown): string => JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

// Issue #53: names this build on the page, so docketship's bridge is distinguishable from claude-conductor's `picker-live` one.
const SOURCE_BADGE_STYLE =
  'position:fixed;bottom:8px;right:8px;z-index:50;padding:2px 8px;border-radius:4px;font:600 11px/16px ui-monospace,monospace;background:#2563eb;color:#fff;pointer-events:none'

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

/**
 * LIVE-RELOAD (#79): `buildId` is on the badge text and as `data-build-id` (which `main.tsx` reads as the build this page loaded), and versions `/page.js` and `/page.css` so a reload never reuses a cached older copy.
 * DEV-HMR (#80): `devEntry` is `pnpm dev`'s module entry (a path Vite serves). Set, the shell loads it as a
 * module (Vite injects its client and CSS) in place of the built `/page.css` and `/page.js`; the badge keeps `buildId`.
 */
export function pageHtml(
  project: string | null,
  hostAppearance: 'light' | 'dark' | null = null,
  buildId: string = BUILD_ID,
  devEntry?: string,
  defaultTheme: string | null = null,
  synced = false,
  hub: PageHubConfig | 'same-origin' | null = null,
  sentryDsn: string | null = null,
  origin: string | null = null,
): string {
  // #2358: a page the hub serves reads the hub at its own origin and authenticates with the session cookie, so the shell carries no URL and no token.
  // `sentryDsn` is the hub's `SENTRY_DSN`; the page starts Sentry with it (`main.tsx`).
  const sentryField = sentryDsn === null || sentryDsn === '' ? {} : { sentryDsn }
  const hubValue = hub === null ? null : hub === 'same-origin' ? { sameOrigin: true, ...sentryField } : { url: hub.url, token: hub.token, ...sentryField }
  const hubConfig = hubValue === null ? '' : `<script type="application/json" id="${HUB_CONFIG_ELEMENT_ID}">${scriptJson(hubValue)}</script>\n`
  const styleLink = devEntry === undefined ? `<link rel="stylesheet" href="/page.css?v=${escapeHtml(buildId)}">\n` : ''
  const script =
    devEntry === undefined
      ? `<script src="/page.js?v=${escapeHtml(buildId)}"></script>`
      : `<script type="module" src="${escapeHtml(devEntry)}"></script>`
  const hostAttr = hostAppearance === null ? '' : ` data-host-appearance="${hostAppearance}"`
  const startTheme = knownThemeId(defaultTheme)
  const themeAttr = startTheme === null ? '' : ` data-default-theme="${startTheme}"`
  const syncedAttr = synced ? ' data-t3-synced' : ''
  const title = project === null ? 'docketship' : `${project} · docketship`
  return `<!doctype html>
<html lang="en" class="dark" data-theme="t3-code" data-appearance="dark"${hostAttr}${themeAttr}${syncedAttr}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${brandHead(title, origin)}
<script>${themeBootstrapScript(hostAppearance, startTheme, synced)}</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Public+Sans:wght@100;200;300;400;500;600;700;800;900&display=swap">
<link rel="stylesheet" href="/theme.css">
${styleLink}<link rel="stylesheet" href="/layout.css">
</head>
<body>
${hubConfig}<div id="app"></div>
<div id="picker-source" style="${SOURCE_BADGE_STYLE}" data-build-id="${escapeHtml(buildId)}">docketship ${escapeHtml(ALPHA_VERSION)} · ${escapeHtml(PICKER_VERSION)} · ${escapeHtml(buildId)}</div>
${script}
</body>
</html>`
}
