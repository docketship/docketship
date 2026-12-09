// docketship#2758: the render command's pure half. A scene file parses strictly, a scene plans its shots, and the fixture directory covers the states the design loop judges.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseScene, planShots } from '../../../src/core/design-scenes.ts'

type Scene = ReturnType<typeof parseScene>

const FIXTURES = join(import.meta.dirname, '../../fixtures/design')
const scenes = (): Scene[] => readdirSync(FIXTURES).filter((n) => n.endsWith('.json')).sort().map((n) => parseScene(n.replace(/\.json$/, ''), readFileSync(join(FIXTURES, n), 'utf8')))
const sceneNamed = (name: string): Scene => scenes().find((s) => s.name === name) ?? (() => { throw new Error(`no scene ${name}`) })()
const frameOf = (name: string) => {
  const scene = sceneNamed(name)
  if (scene.kind !== 'frame') throw new Error(`${name} is not a frame scene`)
  return scene.frame
}
const rowsOf = (scene: Scene) => (scene.kind === 'picker' ? scene.payload.rows : [])

describe('parseScene', () => {
  const payload = { rows: [], health: { asOf: '2026-11-10T14:00:00.000Z' } }

  it('reads a picker scene and a frame scene by their kind', () => {
    expect(parseScene('picker-x', JSON.stringify({ kind: 'picker', now: '2026-11-10T14:05:00.000Z', payload })).kind).toBe('picker')
    expect(parseScene('frame', JSON.stringify({ kind: 'frame', now: '2026-11-10T14:05:00.000Z', frame: { asOf: 'x', environments: [], incidents: [], health: { bridgeAsOf: 'x' } } })).kind).toBe('frame')
  })

  it('reads a frame-layout scene: a frame and 24 token numbers', () => {
    const frame = { asOf: 'x', environments: [], incidents: [], health: { bridgeAsOf: 'x' } }
    const scene = parseScene('frame-layout-x', JSON.stringify({ kind: 'frame-layout', now: '2026-11-13T09:00:00.000Z', frame, tokenSeries: Array.from({ length: 24 }, (_, i) => i) }))
    expect(scene.kind).toBe('frame-layout')
    expect(() => parseScene('frame-layout-x', JSON.stringify({ kind: 'frame-layout', now: '2026-11-13T09:00:00.000Z', frame, tokenSeries: [1, 2] }))).toThrow(/frame-layout-x: tokenSeries/)
  })

  it('names the scene and the field when a file is wrong', () => {
    expect(() => parseScene('picker-bad', '{')).toThrow(/picker-bad: not JSON/)
    expect(() => parseScene('picker-bad', JSON.stringify({ kind: 'picker', now: 'noon', payload }))).toThrow(/picker-bad: now/)
    expect(() => parseScene('picker-bad', JSON.stringify({ kind: 'picker', now: '2026-11-10T14:05:00.000Z', payload: { rows: 'none', health: {} } }))).toThrow(/picker-bad: payload/)
    expect(() => parseScene('x', JSON.stringify({ kind: 'poster', now: '2026-11-10T14:05:00.000Z' }))).toThrow(/x: kind/)
  })

  describe('sources (docketship#5416)', () => {
    const picker = (sources: unknown): string => JSON.stringify({ kind: 'picker', now: '2026-11-10T14:05:00.000Z', payload, sources })
    const sourcesOf = (text: string) => {
      const scene = parseScene('picker-x', text)
      return scene.kind === 'picker' ? scene.sources : undefined
    }

    it('reads rows "pending"', () => {
      expect(sourcesOf(picker({ rows: 'pending' }))).toEqual({ rows: 'pending' })
    })

    it('reads health 503', () => {
      expect(sourcesOf(picker({ health: 503 }))).toEqual({ health: 503 })
    })

    it('rejects an unknown source key, naming the field', () => {
      expect(() => parseScene('picker-x', picker({ views: 'pending' }))).toThrow(/picker-x: sources/)
    })

    it('rejects a status outside 400 to 599', () => {
      expect(() => parseScene('picker-x', picker({ health: 200 }))).toThrow(/picker-x: sources\.health/)
    })

    it('rejects a press in a scene whose reads are held or failed, since no row draws to press', () => {
      const text = JSON.stringify({ kind: 'picker', now: '2026-11-10T14:05:00.000Z', payload, sources: { health: 503 }, press: { row: 'story:acme/widgets#12', op: 'start', status: 422, message: 'no' } })
      expect(() => parseScene('picker-x', text)).toThrow(/picker-x: press/)
    })
  })
})

describe('planShots', () => {
  it('shoots a picker scene at phone and desktop, and a frame scene live and stale at the wall size', () => {
    const shots = planShots(scenes()).map((s) => `${s.file} ${s.width}x${s.height}`)
    expect(shots).toEqual([
      'frame-busy-live-1280x800.png 1280x800',
      'frame-busy-stale-1280x800.png 1280x800',
      'frame-empty-live-1280x800.png 1280x800',
      'frame-empty-stale-1280x800.png 1280x800',
      'frame-layout-alert-1280x800.png 1280x800',
      'frame-layout-busy-1280x800.png 1280x800',
      'frame-layout-calm-1280x800.png 1280x800',
      'frame-live-1280x800.png 1280x800',
      'frame-stale-1280x800.png 1280x800',
      'picker-busy-390x844.png 390x844',
      'picker-busy-1440x900.png 1440x900',
      'picker-empty-390x844.png 390x844',
      'picker-empty-1440x900.png 1440x900',
      'picker-error-390x844.png 390x844',
      'picker-error-1440x900.png 1440x900',
      'picker-health-down-390x844.png 390x844',
      'picker-health-down-1440x900.png 1440x900',
      'picker-loading-390x844.png 390x844',
      'picker-loading-1440x900.png 1440x900',
      'picker-reordered-390x844.png 390x844',
      'picker-reordered-1440x900.png 1440x900',
      'picker-typical-390x844.png 390x844',
      'picker-typical-1440x900.png 1440x900',
    ])
  })
})

describe('the fixtures in tests/fixtures/design', () => {
  it.each(['calm', 'busy', 'alert'])('frame-layout-%s is a frame-layout scene with a home summary and 24 token numbers', (variant) => {
    const scene = sceneNamed(`frame-layout-${variant}`)
    if (scene.kind !== 'frame-layout') throw new Error('not a frame-layout scene')
    expect(scene.frame.home).not.toBeNull()
    expect(scene.tokenSeries).toHaveLength(24)
  })

  it('frame-layout-busy holds the needs-you count and three top items, and frame-layout-calm holds none', () => {
    const needs = (variant: string) => {
      const scene = sceneNamed(`frame-layout-${variant}`)
      return scene.kind === 'frame-layout' ? scene.frame.home?.needs : undefined
    }
    expect(needs('busy')?.count).toBeGreaterThan(0)
    expect(needs('busy')?.top).toHaveLength(3)
    expect(needs('calm')?.count).toBe(0)
  })

  it.each(['picker-typical', 'picker-busy'])('%s holds a needs-you row, a running row and a blocked row', (name) => {
    const sections = new Set(rowsOf(sceneNamed(name)).map((r) => r.presentation.section))
    expect(sections).toContain('needs-you')
    expect(sections).toContain('running')
    expect(sections).toContain('waiting')
    expect(rowsOf(sceneNamed(name)).some((r) => r.state.kind === 'idle' && r.state.facts.kind === 'blocked')).toBe(true)
  })

  it('picker-empty holds no row, and picker-busy holds more rows than one phone screen shows', () => {
    expect(rowsOf(sceneNamed('picker-empty'))).toHaveLength(0)
    expect(rowsOf(sceneNamed('picker-busy')).length).toBeGreaterThanOrEqual(30)
  })

  it('picker-error holds a failed press on a row that exists and a GitHub read failure', () => {
    const scene = sceneNamed('picker-error')
    if (scene.kind !== 'picker') throw new Error('picker-error is not a picker scene')
    expect(scene.press).toMatchObject({ op: 'start', status: 422 })
    expect(scene.payload.rows.find((r) => r.key === scene.press?.row)?.presentation.actions.map((a) => a.op)).toContain('start')
    expect(scene.payload.health.github).not.toBeNull()
    expect(scene.payload.health.unreachable.length).toBeGreaterThan(0)
  })

  it('picker-loading never answers the rows call, and picker-health-down answers the health call with 503; both keep the typical payload', () => {
    const typical = sceneNamed('picker-typical')
    const loading = sceneNamed('picker-loading')
    const down = sceneNamed('picker-health-down')
    if (loading.kind !== 'picker' || down.kind !== 'picker' || typical.kind !== 'picker') throw new Error('not picker scenes')
    expect(loading.sources).toEqual({ rows: 'pending' })
    expect(down.sources).toEqual({ health: 503 })
    expect(loading.payload).toEqual(typical.payload)
    expect(down.payload).toEqual(typical.payload)
  })

  it('picker-reordered draws the typical rows with notes before title, as a viewer who dragged it would', () => {
    const scene = sceneNamed('picker-reordered')
    if (scene.kind !== 'picker') throw new Error('picker-reordered is not a picker scene')
    expect(scene.columnOrder).toEqual(['dot', 'id', 'notes', 'title', 'signal', 'state', 'age', 'action', 'menu'])
    expect(scene.payload.rows).toEqual(rowsOf(sceneNamed('picker-typical')))
  })

  it('every scene reads its clock from `now` and every picker row key is unique', () => {
    for (const scene of scenes()) {
      expect(Number.isNaN(Date.parse(scene.now))).toBe(false)
      const keys = rowsOf(scene).map((r) => r.key)
      expect(new Set(keys).size).toBe(keys.length)
    }
  })

  it('the frame scene has an environment with a working thread', () => {
    expect(frameOf('frame').environments.some((e) => e.counts.working > 0)).toBe(true)
  })

  it('frame-empty holds no environment and no incident', () => {
    expect(frameOf('frame-empty').environments).toHaveLength(0)
    expect(frameOf('frame-empty').incidents).toHaveLength(0)
  })

  it('frame-busy holds more environments and more incidents than the typical frame', () => {
    expect(frameOf('frame-busy').environments.length).toBeGreaterThan(frameOf('frame').environments.length)
    expect(frameOf('frame-busy').incidents.length).toBeGreaterThan(frameOf('frame').incidents.length)
  })
})
