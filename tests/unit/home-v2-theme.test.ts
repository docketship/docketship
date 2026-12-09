// docketship#5078: the /v2 home's theme tokens and the stored choice.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { contrastRatio } from '../helpers/contrast.js'
import { loadV2Theme, saveV2Theme, V2_DARK, V2_LIGHT, V2_THEME_KEY, v2ThemeCss } from '../../src/page/v2/theme.js'

const memory = (): { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void; map: Map<string, string> } => {
  const map = new Map<string, string>()
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) }
}

describe('v2 theme tokens', () => {
  it('every Dark text token scores at least 4.5:1 on the Dark ground #131915', () => {
    const textTokens = { text: V2_DARK.text, muted: V2_DARK.muted, faint: V2_DARK.faint, amberText: V2_DARK.amberText, redText: V2_DARK.redText, greenText: V2_DARK.greenText }
    for (const [name, color] of Object.entries(textTokens)) expect(contrastRatio(color, V2_DARK.ground), name).toBeGreaterThanOrEqual(4.5)
    expect(V2_DARK.ground).toBe('#131915')
  })

  it('every Light text token scores at least 4.5:1 on the Light ground', () => {
    const textTokens = { text: V2_LIGHT.text, muted: V2_LIGHT.muted, faint: V2_LIGHT.faint, amberText: V2_LIGHT.amberText, red: V2_LIGHT.redText, green: V2_LIGHT.greenText }
    for (const [name, color] of Object.entries(textTokens)) expect(contrastRatio(color, V2_LIGHT.ground), name).toBeGreaterThanOrEqual(4.5)
  })

  it('holds the locked values', () => {
    expect(V2_LIGHT.ground).toBe('#E7EDE3')
    expect(V2_DARK.hairline).toBe('#2B342D')
    expect(V2_DARK.outline).toBe('#38443B')
  })

  it('fills a Dark panel with #212925 and leaves a Light panel on the ground', () => {
    expect(V2_DARK.panel).toBe('#212925')
    expect(V2_LIGHT.panel).toBe(V2_LIGHT.ground)
    const textTokens = { text: V2_DARK.text, muted: V2_DARK.muted, faint: V2_DARK.faint, amberText: V2_DARK.amberText, redText: V2_DARK.redText, greenText: V2_DARK.greenText }
    for (const [name, color] of Object.entries(textTokens)) expect(contrastRatio(color, V2_DARK.panel), name).toBeGreaterThanOrEqual(4.5)
    expect(v2ThemeCss()).toContain('--v2-panel:#212925')
    expect(readFileSync(new URL('../../src/page/v2/home-v2.css', import.meta.url), 'utf8')).toMatch(/\.v2-root \.v2-p \{ background: var\(--v2-panel\); \}/)
  })

  it('scopes every custom property to the v2 root', () => {
    const css = v2ThemeCss()
    expect(css).toContain('.v2-root')
    expect(css).toContain('--v2-ground:#131915')
    expect(css).toContain('--v2-ground:#E7EDE3')
  })
})

describe('v2 theme choice', () => {
  it('defaults to system and reads back what it saved under its own key', () => {
    const s = memory()
    expect(loadV2Theme(s)).toBe('system')
    saveV2Theme(s, 'dark')
    expect(s.map.get(V2_THEME_KEY)).toBe('dark')
    expect(V2_THEME_KEY).not.toBe('picker.appearance')
    expect(loadV2Theme(s)).toBe('dark')
  })

  it('reads an unknown stored value as system and survives a throwing storage', () => {
    const s = memory()
    s.setItem(V2_THEME_KEY, 'neon')
    expect(loadV2Theme(s)).toBe('system')
    const broken = { getItem: () => { throw new Error('no') }, setItem: () => { throw new Error('no') }, removeItem: () => undefined }
    expect(loadV2Theme(broken)).toBe('system')
    expect(() => saveV2Theme(broken, 'light')).not.toThrow()
  })
})
