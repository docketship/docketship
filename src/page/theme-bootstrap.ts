import { DEFAULT_THEME_ID, acceptedThemeIds, knownThemeId } from '../core/theme-palettes.js'

/**
 * The inline script `pageHtml()` puts in `<head>` (issue #199): it applies the stored theme before the
 * first paint, so a reload does not flash the default palette while the React bundle loads. The
 * same steps as `theme-pref.ts`'s `loadThemePref` + `applyTheme`, kept in ES5 text because it runs
 * before any bundle; `tests/unit/theme.test.ts` runs it against `applyTheme` for every combination.
 * A storage or matchMedia failure leaves the `<html>` defaults `pageHtml()` already carries.
 * `host` is the bridge's reading of the Mac's appearance (`host-appearance.ts`); when present it
 * replaces `matchMedia` for System, since T3's headless preview pane always reports light.
 * `defaultTheme` (#162) is T3's `defaultTheme` setting; it replaces the built-in theme when none is stored.
 * #396: `synced` (a saved T3 report exists) adds `t3-synced` to the ids a stored `picker.theme` may name.
 * #293: `picker.t3Theme`, the last theme the page followed from T3, comes between a stored `picker.theme` and `defaultTheme`.
 */
export function themeBootstrapScript(host: 'light' | 'dark' | null = null, defaultTheme: string | null = null, synced = false): string {
  return `(function(){try{var ids=${JSON.stringify(acceptedThemeIds(synced))};var h=${JSON.stringify(host)};var t=localStorage.getItem('picker.theme');var a=localStorage.getItem('picker.appearance');if(ids.indexOf(t)<0)t=localStorage.getItem('picker.t3Theme');if(ids.indexOf(t)<0)t=${JSON.stringify(knownThemeId(defaultTheme) ?? DEFAULT_THEME_ID)};if(a!=='light'&&a!=='dark')a=h||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light');var r=document.documentElement;r.setAttribute('data-theme',t);r.setAttribute('data-appearance',a);r.classList.toggle('dark',a==='dark')}catch(e){}})()`
}
