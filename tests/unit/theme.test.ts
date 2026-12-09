import { describe, expect, it } from 'vitest'
import { pageHtml } from '../../src/page/html.js'
import { THEMES } from '../../src/core/theme-palettes.js'
import { themeBootstrapScript } from '../../src/page/theme-bootstrap.js'
import { themeCss } from '../../src/page/theme-css.js'
import { loadThemePref } from '../../src/page/theme-pref.js'
import { memoryStorage } from '../helpers/memory-storage.js'

function fakeRoot() {
  const attrs = new Map<string, string>()
  const classes = new Set<string>()
  return {
    attrs,
    classes,
    setAttribute: (name: string, value: string) => void attrs.set(name, value),
    classList: { toggle: (name: string, on: boolean) => void (on ? classes.add(name) : classes.delete(name)) },
  }
}

describe('THEMES', () => {
  it('lists T3 Code and the five built-in themes, in T3 library order', () => {
    expect(THEMES.map((t) => t.id)).toEqual(['t3-code', 't3-chat', 'grove', 'ocean', 'ember', 'iris'])
    expect(THEMES.map((t) => t.label)).toEqual(['T3 Code', 'T3 Chat', 'Grove', 'Ocean', 'Ember', 'Iris'])
  })

  it('gives every theme a light and a dark value for each role the page reads', () => {
    for (const theme of THEMES) {
      for (const palette of [theme.light, theme.dark]) {
        for (const role of ['canvas', 'surface', 'text', 'textMuted', 'border', 'accent', 'accentForeground', 'error'] as const) {
          expect(palette[role], `${theme.id} ${role}`).not.toBe('')
        }
      }
    }
  })
})

describe('themeCss', () => {
  const css = themeCss()

  it('defines one rule per theme and appearance, keyed on the html attributes', () => {
    for (const theme of THEMES) {
      expect(css).toContain(`html[data-theme="${theme.id}"][data-appearance="light"]{`)
      expect(css).toContain(`html[data-theme="${theme.id}"][data-appearance="dark"]{`)
    }
  })

  it("copies T3's values (Ocean dark canvas, T3 Code light accent)", () => {
    const ocean = css.slice(css.indexOf('html[data-theme="ocean"][data-appearance="dark"]{'))
    expect(ocean.slice(0, ocean.indexOf('}'))).toContain('--pk-canvas:oklch(0.242641 0.024125 250.573)')
    const t3Light = css.slice(css.indexOf('html[data-theme="t3-code"][data-appearance="light"]{'))
    expect(t3Light.slice(0, t3Light.indexOf('}'))).toContain('--pk-accent:#1b4ed8')
  })
})

describe('loadThemePref', () => {
  it('defaults to the T3 Code theme following the system appearance', () => {
    expect(loadThemePref(memoryStorage())).toEqual({ theme: 't3-code', appearance: 'system' })
  })

  it('reads a stored choice', () => {
    const storage = memoryStorage({ 'picker.theme': 'ocean', 'picker.appearance': 'light' })
    expect(loadThemePref(storage)).toEqual({ theme: 'ocean', appearance: 'light' })
  })

  it('falls back per field when a stored value names no theme or appearance', () => {
    const storage = memoryStorage({ 'picker.theme': 'solarized', 'picker.appearance': 'sepia' })
    expect(loadThemePref(storage)).toEqual({ theme: 't3-code', appearance: 'system' })
  })
})



describe('themeBootstrapScript', () => {
  function run(stored: Record<string, string>, prefersDark: boolean, host: 'light' | 'dark' | null = null) {
    const root = fakeRoot()
    new Function('document', 'localStorage', 'matchMedia', themeBootstrapScript(host))(
      { documentElement: root },
      memoryStorage(stored),
      () => ({ matches: prefersDark }),
    )
    return root
  }

  it('applies a stored theme and appearance before the page paints', () => {
    const root = run({ 'picker.theme': 'iris', 'picker.appearance': 'dark' }, false)
    expect(root.attrs.get('data-theme')).toBe('iris')
    expect(root.attrs.get('data-appearance')).toBe('dark')
    expect(root.classes.has('dark')).toBe(true)
  })

  it('defaults to T3 Code and the OS appearance, and ignores an unknown theme id', () => {
    const root = run({ 'picker.theme': 'bogus' }, false)
    expect(root.attrs.get('data-theme')).toBe('t3-code')
    expect(root.attrs.get('data-appearance')).toBe('light')
    expect(root.classes.has('dark')).toBe(false)
  })

  // T3's preview pane runs pages in headless Chrome, which reports light whatever macOS says;
  // the bridge's host hint stands in for matchMedia there.
  it('follows the host appearance hint instead of matchMedia while the appearance is System', () => {
    expect(run({}, false, 'dark').attrs.get('data-appearance')).toBe('dark')
    expect(run({}, true, 'light').attrs.get('data-appearance')).toBe('light')
    expect(run({ 'picker.appearance': 'light' }, false, 'dark').attrs.get('data-appearance')).toBe('light')
  })

})

describe('pageHtml theme wiring', () => {
  it('links /theme.css and inlines the bootstrap script in the head', () => {
    const html = pageHtml('/p')
    expect(html).toContain('<link rel="stylesheet" href="/theme.css">')
    const head = html.slice(0, html.indexOf('</head>'))
    expect(head).toContain(themeBootstrapScript())
  })

  it('carries the T3 Code dark fallback on <html> and applies the stored theme before the stylesheets load', () => {
    const html = pageHtml('/p')
    expect(html).toContain('<html lang="en" class="dark" data-theme="t3-code" data-appearance="dark">')
    expect(html.indexOf(themeBootstrapScript())).toBeLessThan(html.indexOf('href="/theme.css"'))
    expect(html.indexOf(themeBootstrapScript())).toBeLessThan(html.indexOf('href="/page.css?v=dev"'))
  })

  it('marks <html> with the host appearance and inlines the bootstrap for that hint', () => {
    const html = pageHtml('/p', 'dark')
    expect(html).toContain('<html lang="en" class="dark" data-theme="t3-code" data-appearance="dark" data-host-appearance="dark">')
    expect(html).toContain(themeBootstrapScript('dark'))
  })
})

describe('default theme (#162)', () => {
  it('loadThemePref starts from the default theme when no theme is stored, and a stored theme wins', () => {
    expect(loadThemePref(memoryStorage(), 'ember').theme).toBe('ember')
    expect(loadThemePref(memoryStorage({ 'picker.theme': 'iris' }), 'ember').theme).toBe('iris')
    expect(loadThemePref(memoryStorage({ 'picker.theme': 'bogus' }), 'ember').theme).toBe('ember')
    expect(loadThemePref(memoryStorage()).theme).toBe('t3-code')
  })

  it('themeBootstrapScript falls back to the default theme and ignores an unknown one', () => {
    const run = (stored: Record<string, string>, defaultTheme: string | null) => {
      const root = fakeRoot()
      new Function('document', 'localStorage', 'matchMedia', themeBootstrapScript(null, defaultTheme))(
        { documentElement: root },
        memoryStorage(stored),
        () => ({ matches: false }),
      )
      return root.attrs.get('data-theme')
    }
    expect(run({}, 'ember')).toBe('ember')
    expect(run({ 'picker.theme': 'iris' }, 'ember')).toBe('iris')
    expect(run({}, 'bogus')).toBe('t3-code')
    expect(run({}, null)).toBe('t3-code')
  })
})

describe('last followed T3 theme (#293)', () => {
  const run = (stored: Record<string, string>, defaultTheme: string | null = null) => {
    const root = fakeRoot()
    new Function('document', 'localStorage', 'matchMedia', themeBootstrapScript(null, defaultTheme))(
      { documentElement: root },
      memoryStorage(stored),
      () => ({ matches: false }),
    )
    return root.attrs.get('data-theme')
  }

  it('themeBootstrapScript applies picker.t3Theme while picker.theme is unset', () => {
    expect(run({ 'picker.t3Theme': 'ocean' })).toBe('ocean')
  })

  it('a stored picker.theme wins over picker.t3Theme', () => {
    expect(run({ 'picker.theme': 'iris', 'picker.t3Theme': 'ocean' })).toBe('iris')
  })

  it('picker.t3Theme wins over the defaultTheme start', () => {
    expect(run({ 'picker.t3Theme': 'ocean' }, 'ember')).toBe('ocean')
  })

  it('an unknown picker.t3Theme falls through to the defaultTheme start', () => {
    expect(run({ 'picker.t3Theme': 'bogus' }, 'ember')).toBe('ember')
    expect(run({ 'picker.t3Theme': 'bogus' })).toBe('t3-code')
  })
})
