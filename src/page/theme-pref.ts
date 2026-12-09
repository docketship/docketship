import type { Storage } from './project-select.js'
import { DEFAULT_THEME_ID, acceptedThemeIds, knownThemeId } from '../core/theme-palettes.js'

/**
 * No zod or node imports here (`src/page/main.tsx` bundles this module for the browser).
 *
 * The page's own theme choice (issue #199). T3 keeps its selection in renderer localStorage, which
 * this page cannot read, so the choice is stored under the page's own keys (`picker.*`, like
 * `picker.projects`). `theme-bootstrap.ts` repeats the load-and-apply steps inline in `<head>`;
 * `tests/unit/theme.test.ts` runs both against the same table.
 */

type Appearance = 'system' | 'light' | 'dark'

export interface ThemePref {
  theme: string
  appearance: Appearance
}

export const THEME_KEY = 'picker.theme'
const APPEARANCE_KEY = 'picker.appearance'

const APPEARANCES: readonly Appearance[] = ['system', 'light', 'dark']

const DEFAULT_THEME_PREF: ThemePref = { theme: DEFAULT_THEME_ID, appearance: 'system' }

/**
 * Each stored field that names no known theme or appearance falls back to its default. #162:
 * `defaultTheme` (T3's `defaultTheme` setting, via the bridge) replaces the built-in default theme.
 */
export function loadThemePref(storage: Storage, defaultTheme: string | null = null, synced = false): ThemePref {
  const theme = storage.getItem(THEME_KEY)
  const appearance = storage.getItem(APPEARANCE_KEY)
  return {
    theme: theme !== null && acceptedThemeIds(synced).includes(theme) ? theme : (knownThemeId(defaultTheme) ?? DEFAULT_THEME_PREF.theme),
    appearance: APPEARANCES.find((a) => a === appearance) ?? DEFAULT_THEME_PREF.appearance,
  }
}

/** The stored theme when it names a known one; `null` while `picker.theme` is unset, so the page may follow T3's. */
export function storedTheme(storage: Storage, synced = false): string | null {
  const theme = storage.getItem(THEME_KEY)
  return theme !== null && acceptedThemeIds(synced).includes(theme) ? theme : null
}






