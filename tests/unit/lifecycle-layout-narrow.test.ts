// STL-14: at a phone-width container the Flow diagram lays out to fit its width (no sideways scroll), and keeps every label clear of boxes, other labels and other edges, as the wide layout does.
import { describe, expect, it } from 'vitest'
import type { Stage } from '../../packages/core/src/story-lifecycle.js'
import { layoutFlow, type EdgeInput } from '../../src/page/lifecycle-layout.js'

const PAIRS: ReadonlyArray<[Stage, Stage, string]> = [
  ['Building', 'PR & CI', 'open PR x16, 2h'], ['Needs you', 'Building', 'answer x9, 1.5h'], ['Shaping', 'Building', 'approve x9, 20m'], ['PR & CI', 'Merge', 'pass checks x7, 30m'],
  ['Building', 'Needs you', 'ask you x4, 3h'], ['Merge', 'Done', 'merge x4, 5m'], ['Merge', 'PR & CI', 'recheck x1'], ['Done', 'Building', 'unusual x1, 2d'], ['Building', 'Shaping', 'reshape x1, 40m'],
  ['PR & CI', 'Building', 'abandon PR x2, 6h'], ['Building', 'Done', 'close x2, 5d'], ['PR & CI', 'Done', 'merge x1, 50m'], ['Merge', 'Building', 'abandon PR x1, 3h'], ['Needs you', 'Done', 'accept done x2, 4h'],
  ['PR & CI', 'Needs you', 'escalate x3, 2h'], ['Needs you', 'PR & CI', 'resume PR x2, 1h'], ['Merge', 'Needs you', 'escalate x1, 40m'], ['Building', 'Held', 'hold x2, 6h'], ['Held', 'Building', 'release x2, 2d'],
  ['Needs you', 'Held', 'hold x1, 5h'], ['Held', 'Needs you', 'hand to you x1, 3d'], ['Done', 'Needs you', 'reopen x1, 6d'], ['Shaping', 'Held', 'hold x1, 1h'],
]
// A narrow container gets the count alone as label (`x16`).
const EDGES: EdgeInput[] = PAIRS.map(([from, to, text]) => ({ from, to, text: /x\d+/.exec(text)?.[0] ?? text }))

interface Pt { x: number; y: number }
const nums = (d: string): number[] => d.match(/-?\d+(\.\d+)?/g)?.map(Number) ?? []
function samples(d: string): Pt[] {
  const n = nums(d)
  const at = (t: number): Pt => n.length === 4
    ? { x: n[0]! + t * (n[2]! - n[0]!), y: n[1]! + t * (n[3]! - n[1]!) }
    : { x: (1 - t) ** 2 * n[0]! + 2 * t * (1 - t) * n[2]! + t * t * n[4]!, y: (1 - t) ** 2 * n[1]! + 2 * t * (1 - t) * n[3]! + t * t * n[5]! }
  return Array.from({ length: 41 }, (_, i) => at(i / 40))
}
const hit = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
const inside = (p: Pt, r: { x: number; y: number; w: number; h: number }, pad: number): boolean => p.x > r.x + pad && p.x < r.x + r.w - pad && p.y > r.y + pad && p.y < r.y + r.h - pad

describe.each([390, 360, 320])('layoutFlow at a %i px container', (panel) => {
  const layout = layoutFlow(EDGES, panel)
  it('fits the container: the view box is no wider than it, and every box, label and path lies inside it', () => {
    expect(layout.viewBox.width).toBeLessThanOrEqual(panel)
    const { x, width } = layout.viewBox
    const rects = [...Object.values(layout.boxes), ...layout.edges.map((e) => e.label)]
    for (const r of rects) { expect(r.x).toBeGreaterThanOrEqual(x); expect(r.x + r.w).toBeLessThanOrEqual(x + width) }
    for (const e of layout.edges) for (const p of samples(e.d)) { expect(p.x).toBeGreaterThanOrEqual(x); expect(p.x).toBeLessThanOrEqual(x + width) }
  })
  it('keeps every label clear of every box, every other label and every other edge, and every edge clear of every box it does not join', () => {
    const boxes = Object.entries(layout.boxes)
    layout.edges.forEach((edge, i) => {
      const id = `${edge.from}>${edge.to}`
      for (const [, box] of boxes) expect(hit(edge.label, box), `label ${id} overlaps a box`).toBe(false)
      layout.edges.forEach((other, j) => {
        if (i === j) return
        expect(hit(edge.label, other.label), `label ${id} overlaps label ${other.from}>${other.to}`).toBe(false)
        expect(samples(other.d).some((p) => inside(p, edge.label, -1)), `edge ${other.from}>${other.to} crosses label ${id}`).toBe(false)
      })
      for (const [stage, box] of boxes) if (stage !== edge.from && stage !== edge.to) expect(samples(edge.d).some((p) => inside(p, box, 1.5)), `edge ${id} crosses box ${stage}`).toBe(false)
    })
  })
  it('keeps each arrowhead end of an edge off every box it does not join and outside the label of its own edge', () => {
    for (const edge of layout.edges) {
      const end = samples(edge.d).at(-1)!
      expect(inside(end, edge.label, -1), `arrowhead of ${edge.from}>${edge.to} sits in its label`).toBe(false)
    }
  })
})

describe('layoutFlow at a wide container', () => {
  it('keeps the five main boxes on one row at 1000 px', () => {
    const l = layoutFlow(EDGES, 1000)
    expect(new Set(['Shaping', 'Building', 'PR & CI', 'Merge', 'Done'].map((s) => l.boxes[s as Stage].y)).size).toBe(1)
  })
})
