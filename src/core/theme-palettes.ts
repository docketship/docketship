/**
 * T3's themes as the page reads them (issue #199). Colors are copied from T3's
 * `packages/shared/src/themePalettes.ts` (`T3_CODE_*_THEME_COLORS` for the stock palette,
 * `BUILT_IN_THEMES[].variants` for the five built-ins), keeping only the eight roles this page
 * paints. T3 keeps the user's selected theme in its renderer's localStorage, which a page the hub
 * serves cannot read, so the page offers the same palettes as its own choice
 * (`theme-pref.ts`).
 *
 * No zod or node imports here (`src/page/main.tsx` bundles this module for the browser).
 */

/** The roles of T3's `ThemeColors` this page uses. Values are CSS colors (hex or `oklch()`). */
export interface PagePalette {
  canvas: string
  surface: string
  text: string
  textMuted: string
  border: string
  accent: string
  accentForeground: string
  error: string
}

export interface PageTheme {
  id: string
  label: string
  light: PagePalette
  dark: PagePalette
}

// built from T3 origin/main b33eda1399, 5 built-ins
export const THEMES: readonly PageTheme[] = [
  {
    id: 't3-code',
    label: 'T3 Code',
    light: { canvas: '#fcfcfc', surface: '#ffffff', text: '#27272a', textMuted: '#71717b', border: '#e4e4e7', accent: '#1b4ed8', accentForeground: '#ffffff', error: '#fb2c36' },
    dark: { canvas: '#0a0a0a', surface: '#1e1e1e', text: '#f5f5f5', textMuted: '#818181', border: '#373737', accent: '#346bf1', accentForeground: '#ffffff', error: '#fb414a' },
  },
  {
    id: 't3-chat',
    label: 'T3 Chat',
    light: { canvas: 'oklch(0.982446 0.010114 325.653)', surface: 'oklch(0.971835 0.012884 321.894)', text: 'oklch(0.325698 0.116116 325.037)', textMuted: 'oklch(0.494754 0.190937 354.544)', border: 'oklch(0.923531 0.021247 328.096)', accent: 'oklch(0.591646 0.217985 0.584)', accentForeground: 'oklch(1 0 0)', error: 'oklch(0.627117 0.248974 7.734)' },
    dark: { canvas: 'oklch(0.22813 0.020366 307.469)', surface: 'oklch(0.267101 0.02016 311.799)', text: 'oklch(0.980735 0.004092 301.426)', textMuted: 'oklch(0.880303 0.03077 342.696)', border: 'oklch(0.266943 0.015262 302.425)', accent: 'oklch(0.460685 0.185347 4.099)', accentForeground: 'oklch(0.901233 0.057189 343.694)', error: 'oklch(0.458704 0.169677 3.815)' },
  },
  {
    id: 'grove',
    label: 'Grove',
    light: { canvas: 'oklch(0.972369 0.005497 157.15)', surface: 'oklch(0.972369 0.005497 157.15)', text: 'oklch(0.222003 0.03479 328.979)', textMuted: 'oklch(0.540472 0.014944 326.176)', border: 'oklch(0.864831 0.01312 167.255)', accent: 'oklch(0.523295 0.112292 158.089)', accentForeground: 'oklch(0.990339 0.008411 325.64)', error: 'oklch(0.637823 0.237287 25.436)' },
    dark: { canvas: 'oklch(0.260865 0.02152 162.75)', surface: 'oklch(0.260865 0.02152 162.75)', text: 'oklch(0.990339 0.008411 325.64)', textMuted: 'oklch(0.666747 0.004239 187.292)', border: 'oklch(0.457475 0.044046 160.971)', accent: 'oklch(0.796228 0.133058 157.319)', accentForeground: 'oklch(0.222003 0.03479 328.979)', error: 'oklch(0.655108 0.221148 23.473)' },
  },
  {
    id: 'ocean',
    label: 'Ocean',
    light: { canvas: 'oklch(0.974199 0.002856 241.597)', surface: 'oklch(0.974199 0.002856 241.597)', text: 'oklch(0.222003 0.03479 328.979)', textMuted: 'oklch(0.541555 0.017468 323.531)', border: 'oklch(0.867646 0.013482 252.362)', accent: 'oklch(0.536684 0.120219 247.01)', accentForeground: 'oklch(0.990339 0.008411 325.64)', error: 'oklch(0.637823 0.237287 25.436)' },
    dark: { canvas: 'oklch(0.242641 0.024125 250.573)', surface: 'oklch(0.242641 0.024125 250.573)', text: 'oklch(0.990339 0.008411 325.64)', textMuted: 'oklch(0.652227 0.01149 273.31)', border: 'oklch(0.438653 0.039496 245.44)', accent: 'oklch(0.758933 0.105833 241.548)', accentForeground: 'oklch(0.222003 0.03479 328.979)', error: 'oklch(0.655108 0.221148 23.473)' },
  },
  {
    id: 'ember',
    label: 'Ember',
    light: { canvas: 'oklch(0.976527 0.002685 60.725)', surface: 'oklch(0.976527 0.002685 60.725)', text: 'oklch(0.222003 0.03479 328.979)', textMuted: 'oklch(0.543023 0.017316 331.964)', border: 'oklch(0.870631 0.013204 39.431)', accent: 'oklch(0.552831 0.129438 44.656)', accentForeground: 'oklch(0.990339 0.008411 325.64)', error: 'oklch(0.637823 0.237287 25.436)' },
    dark: { canvas: 'oklch(0.245899 0.019144 42.044)', surface: 'oklch(0.245899 0.019144 42.044)', text: 'oklch(0.990339 0.008411 325.64)', textMuted: 'oklch(0.654017 0.009505 13.287)', border: 'oklch(0.44099 0.040202 48.807)', accent: 'oklch(0.762174 0.124117 52.082)', accentForeground: 'oklch(0.222003 0.03479 328.979)', error: 'oklch(0.655108 0.221148 23.473)' },
  },
  {
    id: 'iris',
    label: 'Iris',
    light: { canvas: 'oklch(0.976531 0.003855 303.226)', surface: 'oklch(0.976531 0.003855 303.226)', text: 'oklch(0.222003 0.03479 328.979)', textMuted: 'oklch(0.543042 0.018894 325.652)', border: 'oklch(0.869608 0.018226 303.859)', accent: 'oklch(0.525348 0.15373 294.176)', accentForeground: 'oklch(0.990339 0.008411 325.64)', error: 'oklch(0.637823 0.237287 25.436)' },
    dark: { canvas: 'oklch(0.225975 0.031062 293.741)', surface: 'oklch(0.225975 0.031062 293.741)', text: 'oklch(0.990339 0.008411 325.64)', textMuted: 'oklch(0.640465 0.016197 304.171)', border: 'oklch(0.40874 0.058536 295.893)', accent: 'oklch(0.671712 0.169136 293.929)', accentForeground: 'oklch(0.222003 0.03479 328.979)', error: 'oklch(0.655108 0.221148 23.473)' },
  },
]

export const DEFAULT_THEME_ID = 't3-code'

const THEME_IDS: readonly string[] = THEMES.map((t) => t.id)

/** #396: the saved T3 report is one more entry of the Theme select; `theme-setup.ts` scopes its rule to this id. Valid only while a report is saved. */
export const SYNCED_THEME_ID = 't3-synced'
export const SYNCED_THEME_LABEL = 'Match T3'

/** The ids the page accepts: the built-in themes, plus the synced one while a report is saved. */
export function acceptedThemeIds(synced: boolean): readonly string[] {
  return synced ? [...THEME_IDS, SYNCED_THEME_ID] : THEME_IDS
}

/** #162: the theme `t3 theme set` wrote, kept only when it names a known theme. */
export function knownThemeId(id: string | null | undefined): string | null {
  return id !== null && id !== undefined && THEME_IDS.includes(id) ? id : null
}
