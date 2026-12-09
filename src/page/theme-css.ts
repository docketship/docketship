import { THEMES, type PagePalette } from '../core/theme-palettes.js'

const APPEARANCES = ['light', 'dark'] as const

function declarations(palette: PagePalette, appearance: (typeof APPEARANCES)[number]): string {
  return [
    `--pk-canvas:${palette.canvas}`,
    `--pk-surface:${palette.surface}`,
    `--pk-text:${palette.text}`,
    `--pk-text-muted:${palette.textMuted}`,
    `--pk-border:${palette.border}`,
    `--pk-accent:${palette.accent}`,
    `--pk-accent-fg:${palette.accentForeground}`,
    `--pk-error:${palette.error}`,
    `color-scheme:${appearance}`,
  ].join(';')
}

/**
 * One rule per theme and appearance (issue #199), keyed on the attributes `theme-pref.ts`'s
 * `applyTheme` (and the inline `theme-bootstrap.ts` script) set on `<html>`. `styles.css` derives
 * every page color from these `--pk-*` properties. Pure and synchronous; served at `GET /theme.css`
 * (`app.ts`), like `layout-css.ts`'s `/layout.css`.
 */
export function themeCss(): string {
  return THEMES.flatMap((theme) =>
    APPEARANCES.map(
      (appearance) => `html[data-theme="${theme.id}"][data-appearance="${appearance}"]{${declarations(theme[appearance], appearance)};}`,
    ),
  ).join('\n')
}
