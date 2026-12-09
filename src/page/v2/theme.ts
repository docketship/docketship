import type { Storage } from '../project-select.js'

// docketship#5078 (reqts/home-hierarchy.md, Visual system): the colors of the /v2 home as CSS custom properties scoped to `.v2-root`, in a Light (sage) and a Dark (Forest subtle) set, and the
// owner's System / Light / Dark choice, stored under its own key in the page's prefs storage. No zod or node imports (the page bundles this module).

export type V2Choice = 'system' | 'light' | 'dark'
export const V2_CHOICES: readonly V2Choice[] = ['system', 'light', 'dark']
/** The storage key of the choice; the page's own theme (`picker.appearance`) is a different key. */
export const V2_THEME_KEY = 'v2-theme'

export interface V2Palette {
  ground: string
  /** The fill of a `.v2-p` panel. */
  panel: string
  /** Text, filled bars and ink buttons. */
  text: string
  /** The text on a filled button. */
  onFill: string
  outline: string
  outlineWidth: string
  muted: string
  faint: string
  hairline: string
  /** The bar track. */
  track: string
  hover: string
  /** A dash or dashed line: a zero cell, an idle sparkline. */
  dash: string
  amberText: string
  amberFill: string
  redText: string
  redFill: string
  greenText: string
}

export const V2_LIGHT: V2Palette = {
  ground: '#E7EDE3',
  panel: '#E7EDE3',
  text: '#1E211D',
  onFill: '#E7EDE3',
  outline: '#1E211D',
  outlineWidth: '1.5px',
  muted: '#5C6157',
  faint: '#61675C',
  hairline: '#DCE2D8',
  track: '#D5DCD0',
  hover: '#DDE4D8',
  dash: '#B9C2B4',
  amberText: '#8A5700',
  amberFill: '#E5A24A',
  redText: '#A8261F',
  redFill: '#A8261F',
  greenText: '#166843',
}

export const V2_DARK: V2Palette = {
  ground: '#131915',
  panel: '#212925',
  text: '#E3EADF',
  onFill: '#131915',
  outline: '#38443B',
  outlineWidth: '1px',
  muted: '#A9B2A3',
  faint: '#949D8E',
  hairline: '#2B342D',
  track: '#2B342D',
  hover: '#1C241E',
  dash: '#5C6157',
  amberText: '#E8B04E',
  amberFill: '#E5A24A',
  redText: '#FF8B7B',
  redFill: '#A8261F',
  greenText: '#6DD39A',
}

const declarations = (p: V2Palette): string =>
  `--v2-ground:${p.ground};--v2-panel:${p.panel};--v2-text:${p.text};--v2-on-fill:${p.onFill};--v2-outline:${p.outline};--v2-outline-w:${p.outlineWidth};--v2-muted:${p.muted};--v2-faint:${p.faint};--v2-hairline:${p.hairline};--v2-track:${p.track};--v2-hover:${p.hover};--v2-dash:${p.dash};--v2-amber-text:${p.amberText};--v2-amber-fill:${p.amberFill};--v2-red-text:${p.redText};--v2-red-fill:${p.redFill};--v2-green-text:${p.greenText};`

/** The stylesheet text of both palettes. `data-v2-theme` on the root is `light`, `dark` or `system`; system follows the browser's scheme. */
export function v2ThemeCss(): string {
  return [
    `.v2-root{${declarations(V2_LIGHT)}}`,
    `.v2-root[data-v2-theme="dark"]{${declarations(V2_DARK)}}`,
    `@media (prefers-color-scheme: dark){.v2-root[data-v2-theme="system"]{${declarations(V2_DARK)}}}`,
  ].join('\n')
}

export function loadV2Theme(storage: Storage): V2Choice {
  try {
    const stored = storage.getItem(V2_THEME_KEY)
    return V2_CHOICES.find((c) => c === stored) ?? 'system'
  } catch {
    return 'system'
  }
}

export function saveV2Theme(storage: Storage, choice: V2Choice): void {
  try {
    storage.setItem(V2_THEME_KEY, choice)
  } catch {
    // The choice still applies for this visit; only a reload loses it.
  }
}

/** The palette a choice resolves to; `system` follows the browser's scheme (`prefersDark`). */
function v2PaletteFor(choice: V2Choice, prefersDark: boolean): V2Palette {
  return choice === 'dark' || (choice === 'system' && prefersDark) ? V2_DARK : V2_LIGHT
}

/**
 * docketship#5085: paints the ground under `.v2-root`. The page's own `html`/`body` rules (`--pk-canvas`, the old theme's dark `<html>`) would otherwise show around and below the root. Writes the
 * --v2-* custom properties, `color-scheme` and the ground onto `<html>`, and the ground onto `<body>`, as inline styles; returns a function that puts back what was there.
 */
export function applyV2Ground(choice: V2Choice, prefersDark: boolean, doc: Document = document): () => void {
  const palette = v2PaletteFor(choice, prefersDark)
  const html = doc.documentElement
  const body = doc.body
  const before = { html: html.getAttribute('style'), body: body.getAttribute('style') }
  for (const decl of declarations(palette).split(';')) {
    const at = decl.indexOf(':')
    if (at > 0) html.style.setProperty(decl.slice(0, at), decl.slice(at + 1))
  }
  html.style.setProperty('color-scheme', palette === V2_DARK ? 'dark' : 'light')
  html.style.setProperty('background', palette.ground)
  body.style.setProperty('background', palette.ground)
  body.style.setProperty('padding-bottom', '0')
  const restore = (el: HTMLElement, style: string | null): void => (style === null ? el.removeAttribute('style') : el.setAttribute('style', style))
  return () => {
    restore(html, before.html)
    restore(body, before.body)
  }
}
