// docketship#3323 (epic #3320): the frame layout mockup is a pure function of a fixture. These tests read its HTML and CSS as text; the padding of each box is measured in Chromium by tests/integration/design-render-cli.test.ts.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bandOf, frameLayoutCss, frameLayoutHtml, oklchToHex, OCEAN } from '../../../src/core/frame-layout-mockup.ts'
import { parseScene } from '../../../src/core/design-scenes.ts'
import { THEMES } from '../../../src/core/theme-palettes.ts'

const FIXTURES = join(import.meta.dirname, '../../fixtures/design')
const layoutScene = (variant: 'calm' | 'busy' | 'alert') => {
  const scene = parseScene(`frame-layout-${variant}`, readFileSync(join(FIXTURES, `frame-layout-${variant}.json`), 'utf8'))
  if (scene.kind !== 'frame-layout') throw new Error(`frame-layout-${variant} is a ${scene.kind} scene`)
  return scene
}

describe('bandOf', () => {
  it.each([
    ['calm', 'healthy', 'Healthy and moving', 'heartbeat 8 s ago'],
    ['busy', 'needs', 'Needs you', 'heartbeat 12 s ago'],
    ['alert', 'stopped', 'Stopped', 'heartbeat 14 min ago'],
  ] as const)('reads %s as %s: "%s", "%s"', (variant, kind, label, heartbeat) => {
    const scene = layoutScene(variant)
    expect(bandOf(scene.frame, new Date(scene.now))).toEqual({ kind, label, heartbeat })
  })

  it('reads a frame whose every machine is unreachable as Stopped even with a fresh heartbeat', () => {
    const scene = layoutScene('calm')
    const frame = { ...scene.frame, environments: scene.frame.environments.map((e) => ({ ...e, reachable: false })) }
    expect(bandOf(frame, new Date(scene.now)).kind).toBe('stopped')
  })
})

describe('frameLayoutHtml', () => {
  it.each(['calm', 'busy', 'alert'] as const)('%s draws the six zones, each once', (variant) => {
    const scene = layoutScene(variant)
    const zones = [...frameLayoutHtml(scene).matchAll(/data-zone="([a-z]+)"/g)].map((m) => m[1])
    expect(zones).toEqual(['band', 'machines', 'needs', 'pace', 'runway', 'controls'])
  })

  it('writes the band label of each fixture into the band zone', () => {
    const bandText = (variant: 'calm' | 'busy' | 'alert') => frameLayoutHtml(layoutScene(variant)).split('data-zone="band"')[1]?.split('data-zone="')[0] ?? ''
    expect(bandText('calm')).toContain('Healthy and moving')
    expect(bandText('busy')).toContain('Needs you')
    expect(bandText('alert')).toContain('Stopped')
  })

  it('draws each machine with its label, a slot per thread and an activity sparkline', () => {
    const scene = layoutScene('busy')
    const html = frameLayoutHtml(scene)
    for (const env of scene.frame.environments) expect(html).toContain(`>${env.label}<`)
    expect((html.match(/class="slot /g) ?? []).length).toBe(scene.frame.environments.reduce((n, e) => n + e.threads.length, 0))
    expect((html.match(/data-spark="activity"/g) ?? []).length).toBe(scene.frame.environments.length)
  })

  it('draws the needs-you count and the top three titles of the busy fixture, and a token sparkline in runway', () => {
    const scene = layoutScene('busy')
    const html = frameLayoutHtml(scene)
    expect(scene.frame.home?.needs.top).toHaveLength(3)
    for (const item of scene.frame.home?.needs.top ?? []) expect(html).toContain(item.title)
    expect(html).toContain('data-spark="tokens"')
    expect(html).toContain('>4<')
  })

  it('escapes a title that holds markup', () => {
    const scene = layoutScene('busy')
    const home = scene.frame.home
    if (home === null || home === undefined) throw new Error('busy fixture has no home')
    const hostile = { ...scene, frame: { ...scene.frame, home: { ...home, needs: { ...home.needs, top: [{ title: '<img src=x onerror=1>', repo: 'a/b', question: '<img src=x onerror=1>', threadUrl: null }] } } } }
    expect(frameLayoutHtml(hostile)).not.toContain('<img src=x')
  })
})

describe('the mockup stylesheet', () => {
  const css = frameLayoutCss()

  it.each([
    ['CSS Grid', /display:\s*(inline-)?grid|grid-template/],
    ['var()', /var\(/],
    ['flex gap', /(^|[;{\s])(row-|column-)?gap\s*:/],
    ['color-mix', /color-mix/],
    ['oklch', /oklch\(/],
    ['a side bar (one-sided border)', /border-(left|right)\s*:/],
  ])('holds no %s, which Chrome 44 cannot draw or the owner ruled out', (_name, banned) => {
    expect(css).not.toMatch(banned)
  })

  it('paints with six-digit hex colours converted from the Ocean dark palette', () => {
    const ocean = THEMES.find((t) => t.id === 'ocean')
    if (ocean === undefined) throw new Error('no Ocean theme')
    expect(OCEAN.canvas).toBe(oklchToHex(ocean.dark.canvas))
    expect(OCEAN.accent).toBe(oklchToHex(ocean.dark.accent))
    for (const hex of Object.values(OCEAN)) expect(hex).toMatch(/^#[0-9a-f]{6}$/)
    expect(css).toContain(OCEAN.canvas)
  })

  it('declares at least 5 px of padding on every box class', () => {
    const rules = [...css.matchAll(/\.box[^{]*\{([^}]*)\}/g)].map((m) => m[1] ?? '').join(';')
    expect(rules).toMatch(/padding:\s*([5-9]|\d{2,})px/)
  })
})

describe('oklchToHex', () => {
  it('converts white, black and a mid colour to hex', () => {
    expect(oklchToHex('oklch(1 0 0)')).toBe('#ffffff')
    expect(oklchToHex('oklch(0 0 0)')).toBe('#000000')
    expect(oklchToHex('oklch(0.242641 0.024125 250.573)')).toMatch(/^#[0-9a-f]{6}$/)
  })

  it('passes a hex colour through', () => {
    expect(oklchToHex('#1e1e1e')).toBe('#1e1e1e')
  })

  it('throws on a colour it cannot read', () => {
    expect(() => oklchToHex('red')).toThrow(/oklch/)
  })
})
