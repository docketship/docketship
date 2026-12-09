// @vitest-environment jsdom
// The /v2 pages' shared press, hover and busy rules live in home-v2.css and the reduced-motion overrides in v2-motion.css (frame.tsx loads both on every v2 page).
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { contrastRatio } from '../helpers/contrast.js'
import { V2_DARK, V2_LIGHT, type V2Palette } from '../../src/page/v2/theme.js'

const css = readFileSync('src/page/v2/home-v2.css', 'utf8')
const motion = readFileSync('src/page/v2/v2-motion.css', 'utf8')

describe('home-v2.css button feedback', () => {
  it('gives every button a pointer and a transition under .v2-root', () => {
    expect(css).toMatch(/\.v2-root button[^{]*\{[^}]*cursor: pointer; transition: background-color \.12s, color \.12s, transform \.06s, opacity \.12s;/)
  })

  it('fades a filled button and tints an outline button on hover', () => {
    expect(css).toMatch(/\.v2-root button:not\(:disabled\):hover[^{]*\{ opacity: \.8; \}/)
    expect(css).toMatch(/\.v2-root \.v2-ghost:not\(:disabled\):hover[^{]*\{[^}]*background: var\(--v2-track\)/)
  })

  it('presses a button down on :active', () => {
    expect(css).toMatch(/\.v2-root button:not\(:disabled\):active[^{]*\{ transform: translateY\(1px\) scale\(\.97\); \}/)
  })

  it('draws the busy ring from currentColor and spins it', () => {
    expect(css).toMatch(/\.v2-root \.v2-spin \{[^}]*border: 2px solid currentColor;[^}]*animation: v2-spin/)
    expect(css).toContain('@keyframes v2-spin')
  })

  it('drops the press transform and the spinner animation under prefers-reduced-motion', () => {
    const block = motion.slice(motion.indexOf('@media (prefers-reduced-motion: reduce)'))
    expect(block).toMatch(/:active[^{]*\{ transform: none; \}/)
    expect(block).toMatch(/\.v2-spin \{[^}]*animation: none;/)
  })

  it('replaces the frozen spinner arc with a full ring under prefers-reduced-motion', () => {
    const block = motion.slice(motion.indexOf('@media (prefers-reduced-motion: reduce)'))
    expect(block).toMatch(/\.v2-spin \{[^}]*border-right-color: currentColor;/)
  })

  it('gives the 200 ms hitstop class a motion form and a color-change form under prefers-reduced-motion', () => {
    const outside = motion.slice(0, motion.indexOf('@media (prefers-reduced-motion: reduce)'))
    expect(outside).toMatch(/\.v2-root \.v2-hitstop \{[^}]*animation: v2-hitstop 200ms/)
    expect(outside).toContain('@keyframes v2-hitstop')
    const block = motion.slice(motion.indexOf('@media (prefers-reduced-motion: reduce)'))
    expect(block).toMatch(/\.v2-hitstop \{[^}]*animation: v2-hitstop-tint 200ms/)
    expect(motion).toContain('@keyframes v2-hitstop-tint')
    const motionKeyframes = motion.slice(motion.indexOf('@keyframes v2-hitstop '), motion.indexOf('@keyframes v2-hitstop-tint'))
    expect(motionKeyframes).toMatch(/transform:/)
    const tint = /@keyframes v2-hitstop-tint \{.*\}\n/.exec(motion)?.[0] ?? ''
    expect(tint).toMatch(/background-color:/)
    expect(tint).not.toMatch(/transform:/)
  })

  it('moves the More chevron transition into CSS, and drops it under prefers-reduced-motion', () => {
    const outside = motion.slice(0, motion.indexOf('@media (prefers-reduced-motion: reduce)'))
    expect(outside).toMatch(/\.v2-root \.v2-chevron \{[^}]*transition: transform 120ms;/)
    const block = motion.slice(motion.indexOf('@media (prefers-reduced-motion: reduce)'))
    expect(block).toMatch(/\.v2-chevron \{[^}]*transition: none;/)
  })

  it('keeps the keyboard focus ring', () => {
    expect(css).toContain('.v2-root :focus-visible { outline:')
  })
})

// docketship#5456: the blanket hover rule paints every other button `--v2-track` with `!important`, which beat the dark fill of a filled control and left its `--v2-on-fill` label at 1.16:1 to 1.45:1.
describe('home-v2.css blanket hover tint skips filled controls', () => {
  const selector = /(\.v2-root button:not\(:disabled\)[^{]*?):hover \{[^}]*background: var\(--v2-track\) !important/.exec(css)?.[1]
  const buttonIn = (html: string): HTMLButtonElement => {
    document.body.innerHTML = `<div class="v2-root">${html}</div>`
    return document.querySelector('button') as HTMLButtonElement
  }
  const tinted = (html: string): boolean => buttonIn(html).matches(selector as string)

  it('finds the blanket rule', () => {
    expect(selector).toBeTruthy()
  })

  it.each([
    ['Lessons Accept button', '<button class="v2-les-pill">Accept</button>'],
    ['Setup primary button', '<button class="v2s-pill">Continue</button>'],
    ['Needs active tab', '<button class="v2-nd-tab" aria-pressed="true">NEEDS 3</button>'],
    ['Lessons active chip', '<button class="v2-les-chip" aria-pressed="true">All</button>'],
    ['Settings active chip', '<button class="v2-set-chip" aria-current="true">Tier</button>'],
    ['Setup chip that is on', '<button class="v2s-chip on">Merge</button>'],
    ['Setup remove chip', '<button class="v2s-remove" aria-label="Remove repo">repo</button>'],
    ['theme switch option', '<span class="v2s-theme"><button aria-pressed="true">Dark</button></span>'],
    ['Rows Flow selected tab', '<span class="v2-seg" role="tablist"><button role="tab" aria-selected="true">Flow</button></span>'],
    ['ON switch', '<button role="switch" aria-checked="true" aria-label="Auto">x</button>'],
  ])('does not paint %s with --v2-track on hover', (_name, html) => {
    expect(tinted(html)).toBe(false)
  })

  it('still tints a plain button, an inactive chip and an unpressed toggle', () => {
    expect(tinted('<button>Plain</button>')).toBe(true)
    expect(tinted('<button class="v2s-chip">Merge</button>')).toBe(true)
    expect(tinted('<button aria-pressed="false">Off</button>')).toBe(true)
  })

  it('keeps the filled control on the .8 fade, which is the only hover change it gets', () => {
    expect(css).toMatch(/\.v2-root button:not\(:disabled\):hover[^{]*\{ opacity: \.8; \}/)
  })

  // The fade composites the fill and the label over the ground at 80%, so the contrast is measured on the blended colors.
  const blend = (fg: string, bg: string, a: number): string => {
    const ch = (hex: string, i: number): number => Number.parseInt(hex.slice(i, i + 2), 16)
    return `#${[1, 3, 5].map((i) => Math.round(ch(fg, i) * a + ch(bg, i) * (1 - a)).toString(16).padStart(2, '0')).join('')}`
  }
  it.each([['Light', V2_LIGHT], ['Dark', V2_DARK]] as ReadonlyArray<readonly [string, V2Palette]>)('a filled control keeps at least 4.5:1 on hover in %s', (_name, p) => {
    const fill = blend(p.text, p.ground, 0.8)
    const label = blend(p.onFill, p.ground, 0.8)
    expect(contrastRatio(label, fill)).toBeGreaterThanOrEqual(4.5)
  })

  it('shows the bug: a --v2-track fill under the --v2-on-fill label is below 4.5:1 in both palettes', () => {
    for (const p of [V2_LIGHT, V2_DARK]) expect(contrastRatio(p.onFill, p.track)).toBeLessThan(4.5)
  })
})
