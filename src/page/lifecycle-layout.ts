// STL-10: the geometry of the Flow tab's diagram. Pure: stage boxes, one path per observed move, a label rect per move, and a viewBox that fits what is drawn.
// Main row (Shaping, Building, PR & CI, Merge, Done): a move to the next box is a straight arrow between the boxes (label above it), the move back a second straight line below it (label below it); a move that skips a
// box arcs above the row, each arc at its own height. Bottom row (Held on the left, Needs you wide on the right): a move down and its return are two near-vertical lines, offset left and right, with the labels beside
// the lines. A label that would cover a box, another label or another edge moves along its edge to a free spot.
import type { Stage } from '../../packages/core/src/story-lifecycle.js'

interface Point {
  x: number
  y: number
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export interface EdgeInput {
  from: Stage
  to: Stage
  /** The text of the label. */
  text: string
}

interface PlacedEdge {
  from: Stage
  to: Stage
  d: string
  label: Rect
}

export interface FlowLayout {
  boxes: Record<Stage, Rect>
  edges: PlacedEdge[]
  viewBox: { x: number; y: number; width: number; height: number }
}

const BOX_W = 72
const BOX_H = 32
const MARGIN = 10
const MAIN_Y = 0
const BOTTOM_Y = 230
const LABEL_H = 16
/** Width of a character of an edge label at 11 px, and the room around the text. */
const CHAR_W = 6.2
const LABEL_PAD = 8
/** Narrower than this, the labels between neighbouring boxes of the one-row layout no longer fit; the diagram stacks its boxes in one column instead (`layoutNarrow`). */
const MIN_FLOW_WIDTH = 760
/** Narrower than this, even the column layout does not fit its labels; the diagram keeps this width and its container scrolls. */
const MIN_NARROW_WIDTH = 320
const ARROW_GAP = 1
const PAD = 10
/** Fractions along an edge where a label may sit, best first. */
const SPOTS = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74, 0.18, 0.82, 0.12, 0.88, ...Array.from({ length: 17 }, (_, i) => Math.round(10 + 5 * i) / 100)]

const MAIN_STAGES: readonly Stage[] = ['Shaping', 'Building', 'PR & CI', 'Merge', 'Done']

const round = (value: number): number => Math.round(value * 10) / 10

const isMain = (stage: Stage): boolean => MAIN_STAGES.includes(stage)

interface Geometry {
  d: string
  /** The point a fraction `t` along the edge. */
  at: (t: number) => Point
  /** How a label sits at a spot: centred on it, left of it or right of it; or fixed in place. */
  place: { kind: 'centre' } | { kind: 'left' } | { kind: 'right' } | { kind: 'fixed'; rect: Rect }
}

const lineAt = (a: Point, b: Point) => (t: number): Point => ({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) })
const quadAt = (a: Point, c: Point, b: Point) => (t: number): Point => ({
  x: (1 - t) ** 2 * a.x + 2 * t * (1 - t) * c.x + t * t * b.x,
  y: (1 - t) ** 2 * a.y + 2 * t * (1 - t) * c.y + t * t * b.y,
})

const line = (a: Point, b: Point, place: Geometry['place']): Geometry => ({ d: `M${round(a.x)},${round(a.y)} L${round(b.x)},${round(b.y)}`, at: lineAt(a, b), place })

const sizeOf = (text: string): { w: number; h: number } => ({ w: round(text.length * CHAR_W + LABEL_PAD), h: LABEL_H })

const overlaps = (a: Rect, b: Rect, pad = 0): boolean => a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad
const contains = (r: Rect, p: Point, pad: number): boolean => p.x > r.x - pad && p.x < r.x + r.w + pad && p.y > r.y - pad && p.y < r.y + r.h + pad

/** Lay the boxes and edges out. `edges` come most important first (the placer gives a spot to an earlier edge before a later one). */
export function layoutFlow(edges: readonly EdgeInput[], panelWidth: number): FlowLayout {
  if (isNarrowFlow(panelWidth)) return layoutNarrow(edges, Math.max(MIN_NARROW_WIDTH, Math.floor(panelWidth)))
  const width = Math.floor(panelWidth)
  // The five main boxes are spread over the panel's pixels; every box has the same width. Held sits under the gap between Shaping and Building, Needs you under the gap between PR & CI and Merge.
  const column = (width - 2 * MARGIN - BOX_W) / 4
  const centreX = (stage: Stage): number => MARGIN + BOX_W / 2 + column * MAIN_STAGES.indexOf(stage)
  const boxAt = (x: number, y: number): Rect => ({ x: round(x - BOX_W / 2), y: y - BOX_H / 2, w: BOX_W, h: BOX_H })
  const BOXES: Record<Stage, Rect> = {
    Shaping: boxAt(centreX('Shaping'), MAIN_Y),
    Building: boxAt(centreX('Building'), MAIN_Y),
    'PR & CI': boxAt(centreX('PR & CI'), MAIN_Y),
    Merge: boxAt(centreX('Merge'), MAIN_Y),
    Done: boxAt(centreX('Done'), MAIN_Y),
    Held: boxAt((centreX('Shaping') + centreX('Building')) / 2, BOTTOM_Y),
    'Needs you': boxAt((centreX('PR & CI') + centreX('Merge')) / 2, BOTTOM_Y),
  }
  const top = MAIN_Y - BOX_H / 2
  const bottomOfMain = MAIN_Y + BOX_H / 2
  const bottomTop = BOTTOM_Y - BOX_H / 2
  const geometries = new Map<EdgeInput, Geometry>()

  // Arcs: each at its own height, the short ones lowest; its ends step along the box top so two arcs on one box do not meet.
  const arcs = edges
    .filter((e) => isMain(e.from) && isMain(e.to) && Math.abs(MAIN_STAGES.indexOf(e.from) - MAIN_STAGES.indexOf(e.to)) > 1)
    .sort((a, b) => Math.abs(MAIN_STAGES.indexOf(a.from) - MAIN_STAGES.indexOf(a.to)) - Math.abs(MAIN_STAGES.indexOf(b.from) - MAIN_STAGES.indexOf(b.to)) || MAIN_STAGES.indexOf(a.from) - MAIN_STAGES.indexOf(b.from))
  const departures = new Map<string, number>()
  const arrivals = new Map<string, number>()
  arcs.forEach((edge, rank) => {
    const dir = Math.sign(centreX(edge.to) - centreX(edge.from))
    const out = departures.get(`${edge.from}${dir}`) ?? 0
    const into = arrivals.get(`${edge.to}${dir}`) ?? 0
    departures.set(`${edge.from}${dir}`, out + 1)
    arrivals.set(`${edge.to}${dir}`, into + 1)
    const a = { x: centreX(edge.from) + dir * (24 + 8 * out), y: top }
    const b = { x: centreX(edge.to) - dir * (8 + 8 * into), y: top - ARROW_GAP }
    const height = 44 + 30 * rank
    const control = { x: (a.x + b.x) / 2, y: top - 2 * height }
    geometries.set(edge, { d: `M${round(a.x)},${round(a.y)} Q${round(control.x)},${round(control.y)} ${round(b.x)},${round(b.y)}`, at: quadAt(a, control, b), place: { kind: 'centre' } })
  })

  // Straight arrows between neighbours on the main row.
  const forwardY = MAIN_Y - 5
  const backwardY = MAIN_Y + 9
  for (const edge of edges) {
    if (!isMain(edge.from) || !isMain(edge.to)) continue
    const step = MAIN_STAGES.indexOf(edge.to) - MAIN_STAGES.indexOf(edge.from)
    if (Math.abs(step) !== 1) continue
    const size = sizeOf(edge.text)
    const middle = (centreX(edge.from) + centreX(edge.to)) / 2
    if (step === 1) {
      geometries.set(edge, line({ x: centreX(edge.from) + BOX_W / 2 + ARROW_GAP, y: forwardY }, { x: centreX(edge.to) - BOX_W / 2 - ARROW_GAP, y: forwardY }, { kind: 'fixed', rect: { x: round(middle - size.w / 2), y: forwardY - 3 - size.h, ...size } }))
    } else {
      geometries.set(edge, line({ x: centreX(edge.from) - BOX_W / 2 - ARROW_GAP, y: backwardY }, { x: centreX(edge.to) + BOX_W / 2 + ARROW_GAP, y: backwardY }, { kind: 'fixed', rect: { x: round(middle - size.w / 2), y: backwardY + 3, ...size } }))
    }
  }

  // Lines between a main box and a bottom box: down on the left, up on the right.
  for (const edge of edges) {
    const down = isMain(edge.from) && !isMain(edge.to)
    const up = !isMain(edge.from) && isMain(edge.to)
    if (!down && !up) continue
    const main = down ? edge.from : edge.to
    const bar = BOXES[down ? edge.to : edge.from]
    const landing = Math.min(bar.x + bar.w - 22, Math.max(bar.x + 22, centreX(main)))
    if (down) geometries.set(edge, line({ x: centreX(main) - 10, y: bottomOfMain }, { x: landing - 10, y: bottomTop - ARROW_GAP }, { kind: 'left' }))
    else geometries.set(edge, line({ x: landing + 10, y: bottomTop }, { x: centreX(main) + 10, y: bottomOfMain + ARROW_GAP }, { kind: 'right' }))
  }

  // Held and Needs you side by side: two straight lines in the gap, one above the other.
  const held = BOXES.Held
  const needs = BOXES['Needs you']
  const gapMiddle = (held.x + held.w + needs.x) / 2
  for (const edge of edges) {
    const toHeld = edge.from === 'Needs you' && edge.to === 'Held'
    const toNeeds = edge.from === 'Held' && edge.to === 'Needs you'
    if (!toHeld && !toNeeds) continue
    const size = sizeOf(edge.text)
    if (toHeld) {
      const y = BOTTOM_Y - 5
      geometries.set(edge, line({ x: needs.x - ARROW_GAP, y }, { x: held.x + held.w + ARROW_GAP, y }, { kind: 'fixed', rect: { x: round(gapMiddle - size.w / 2), y: y - 3 - size.h, ...size } }))
    } else {
      const y = BOTTOM_Y + 9
      geometries.set(edge, line({ x: held.x + held.w + ARROW_GAP, y }, { x: needs.x - ARROW_GAP, y }, { kind: 'fixed', rect: { x: round(gapMiddle - size.w / 2), y: y + 3, ...size } }))
    }
  }

  return placeLabels(BOXES, geometries, edges, width)
}

/** Give every edge's label a clear spot and size the view box around what is drawn. */
function placeLabels(BOXES: Record<Stage, Rect>, geometries: Map<EdgeInput, Geometry>, edges: readonly EdgeInput[], width: number, bounded = false): FlowLayout {
  const samples = (g: Geometry): Point[] => Array.from({ length: 41 }, (_, i) => g.at(i / 40))
  const sampled = new Map<EdgeInput, Point[]>()
  for (const [edge, g] of geometries) sampled.set(edge, samples(g))

  // Labels: the fixed ones first, then the others, each at the first spot that is clear.
  const rects = new Map<EdgeInput, Rect>()
  const occupied: Rect[] = Object.values(BOXES)
  for (const [edge, g] of geometries) {
    if (g.place.kind !== 'fixed') continue
    rects.set(edge, g.place.rect)
    occupied.push(g.place.rect)
  }
  const clear = (rect: Rect, own: EdgeInput): boolean => {
    if (bounded && (rect.x < 0 || rect.x + rect.w > width)) return false
    if (occupied.some((other) => overlaps(rect, other, 1))) return false
    for (const [edge, points] of sampled) if (edge !== own && points.some((p) => contains(rect, p, 1))) return false
    return true
  }
  const rectAt = (edge: EdgeInput, g: Geometry, t: number): Rect => {
    const size = sizeOf(edge.text)
    const p = g.at(t)
    if (g.place.kind === 'left') return { x: round(p.x - 4 - size.w), y: round(p.y - size.h / 2), ...size }
    if (g.place.kind === 'right') return { x: round(p.x + 4), y: round(p.y - size.h / 2), ...size }
    return { x: round(p.x - size.w / 2), y: round(p.y - size.h / 2), ...size }
  }
  const ordered = [...geometries.keys()].filter((edge) => geometries.get(edge)?.place.kind !== 'fixed')
  for (const edge of ordered) {
    const g = geometries.get(edge) as Geometry
    const candidates = SPOTS.map((t) => rectAt(edge, g, t))
    const chosen = candidates.find((rect) => clear(rect, edge)) ?? (candidates[0] as Rect)
    rects.set(edge, chosen)
    occupied.push(chosen)
  }

  const placed = edges.flatMap((edge): PlacedEdge[] => {
    const g = geometries.get(edge)
    const label = rects.get(edge)
    return g === undefined || label === undefined ? [] : [{ from: edge.from, to: edge.to, d: g.d, label }]
  })
  const ys: number[] = []
  for (const rect of [...Object.values(BOXES), ...placed.map((e) => e.label)]) {
    ys.push(rect.y, rect.y + rect.h)
  }
  for (const points of sampled.values()) for (const p of points) ys.push(p.y)
  const y0 = Math.min(...ys) - PAD
  // One viewBox unit is one panel pixel, so the text keeps its size.
  return { boxes: BOXES, edges: placed, viewBox: { x: 0, y: round(y0), width, height: round(Math.max(...ys) + PAD - y0) } }
}

/** True when `panelWidth` gets the one-column layout. The caller then passes labels short enough to fit beside the arcs (`x16`); a full label (`open PR x16, 2h`) is wider than the column. */
export const isNarrowFlow = (panelWidth: number): boolean => panelWidth < MIN_FLOW_WIDTH

const STACK: readonly Stage[] = [...MAIN_STAGES, 'Needs you', 'Held']
const PITCH = 96
/** Distance of the two vertical lines between neighbouring boxes from the centre of the column. */
const LANE = 24

/**
 * STL-14: the layout for a container narrower than `MIN_FLOW_WIDTH`. The seven boxes stand in one column (the five main stages, then Needs you and Held). A move between neighbours in the column is a straight vertical line,
 * the move down left of the centre and the move up right of it, with the two short labels between the lines. A move that skips a box arcs out to the right (moves down) or the left (moves up),
 * each arc at its own distance from the column.
 */
function layoutNarrow(edges: readonly EdgeInput[], width: number): FlowLayout {
  const cx = width / 2
  const BOXES = {} as Record<Stage, Rect>
  STACK.forEach((stage, i) => { BOXES[stage] = { x: round(cx - BOX_W / 2), y: i * PITCH - BOX_H / 2, w: BOX_W, h: BOX_H } })
  const index = (stage: Stage): number => STACK.indexOf(stage)
  const geometries = new Map<EdgeInput, Geometry>()
  const rank = { 1: 0, [-1]: 0 } as Record<number, number>
  const skips = edges.filter((e) => Math.abs(index(e.to) - index(e.from)) > 1).sort((a, b) => Math.abs(index(a.to) - index(a.from)) - Math.abs(index(b.to) - index(b.from)) || index(a.from) - index(b.from))
  for (const edge of skips) {
    const dir = index(edge.to) > index(edge.from) ? 1 : -1
    const n = rank[dir] as number
    rank[dir] = n + 1
    const a = { x: cx + dir * (BOX_W / 2), y: index(edge.from) * PITCH + dir * (4 + 4 * n) }
    const b = { x: cx + dir * (BOX_W / 2 + ARROW_GAP), y: index(edge.to) * PITCH - dir * (4 + 4 * n) }
    const out = 10 + 18 * n
    const control = { x: cx + dir * (BOX_W / 2 + 2 * out), y: (a.y + b.y) / 2 }
    geometries.set(edge, { d: `M${round(a.x)},${round(a.y)} Q${round(control.x)},${round(control.y)} ${round(b.x)},${round(b.y)}`, at: quadAt(a, control, b), place: { kind: 'centre' } })
  }
  for (const edge of edges) {
    const step = index(edge.to) - index(edge.from)
    if (Math.abs(step) !== 1) continue
    const size = sizeOf(edge.text)
    const fromY = index(edge.from) * PITCH
    const toY = index(edge.to) * PITCH
    const middle = (fromY + toY) / 2
    // Both labels sit between the two lines, inside the column the arcs stay out of: the move down in the upper row of the gap, the move up in the lower row.
    if (step === 1) {
      geometries.set(edge, line({ x: cx - LANE, y: fromY + BOX_H / 2 }, { x: cx - LANE, y: toY - BOX_H / 2 - ARROW_GAP }, { kind: 'fixed', rect: { x: round(cx - size.w / 2), y: round(middle - 1 - size.h), ...size } }))
    } else {
      geometries.set(edge, line({ x: cx + LANE, y: fromY - BOX_H / 2 }, { x: cx + LANE, y: toY + BOX_H / 2 + ARROW_GAP }, { kind: 'fixed', rect: { x: round(cx - size.w / 2), y: round(middle + 1), ...size } }))
    }
  }
  return placeLabels(BOXES, geometries, edges, width, true)
}
