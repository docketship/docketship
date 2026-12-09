import type { PageRow } from '../core/page-rows-types.js'
import { refOf } from './rows-model.js'

/**
 * The "By dependency" view's model (reqts/dag-view.md): the project's open
 * epics and stories as a graph, the epic map and per-epic story graph built
 * on it, and a layered layout. No DOM, no React, no zod or node imports here
 * (same constraint `rows-model.ts` carries): `src/page/main.tsx` bundles this
 * module for the browser.
 *
 * Story #315: a node is an issue the server sent as a story or epic `PageRow`, keyed by its `owner/repo#N` ref (the form `after`
 * names). Its status colour is `rowTone` (the row's presentation section and need); whether it offers a Start button is the row's
 * own `start` action.
 */

/** A graph node: a shown row, or a ghost (`row: null`) for a blocker ref the payload does not carry. */
interface DagNode {
  /** The issue's `owner/repo#N` ref. */
  id: string
  row: PageRow | null
}

/** `from` blocks `to`. */
export interface DagEdge {
  from: string
  to: string
}

export interface Dag {
  /** Shown rows in payload order, then ghosts in the order their refs were first named. */
  nodes: DagNode[]
  byId: Map<string, DagNode>
  /** Node id -> ids of the open rows that block it. */
  blockers: Map<string, string[]>
  /** Node id -> ids of the rows it blocks. */
  unblocks: Map<string, string[]>
  /** Layer from the top: 0 with no open blocker, else one more than the deepest blocker. */
  depth: Map<string, number>
  /** Shown row ref -> the epic card it belongs to (an epic is its own; `NO_EPIC` when its row names no epic in the payload). */
  epicOf: Map<string, string>
  /** Epic rows the payload carries but the graph does not show (done, without `showDone`); stories under one keep it as their epic. */
  hiddenEpics: Map<string, PageRow>
}

/** The epic map's synthetic card for stories whose row names no epic, or an epic that is not in the payload. */
const NO_EPIC = ':no-epic'

const FAR = 1e9




const REF_RE = /^[^\s:/]+\/[^\s:/]+#(\d+)$/

/** The issue number of an `owner/repo#N` ref; null for anything else. */
function refNumber(ref: string): number | null {
  const match = REF_RE.exec(ref)
  return match?.[1] === undefined ? null : Number.parseInt(match[1], 10)
}


function append(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key)
  if (list === undefined) map.set(key, [value])
  else list.push(value)
}

/**
 * Layer of each id: 0 with no blocker, else one more than the deepest blocker. A blocker already on the
 * current walk counts as 0, so a cycle terminates and both members get a layer; the shallowest layer is
 * always 0.
 */
export function layerDepths(ids: readonly string[], blockersOf: (id: string) => readonly string[]): Map<string, number> {
  const depth = new Map<string, number>()
  const walk = (id: string, path: ReadonlySet<string>): number => {
    const known = depth.get(id)
    if (known !== undefined) return known
    if (path.has(id)) return 0
    const above = blockersOf(id)
    const next = new Set(path).add(id)
    const d = above.length === 0 ? 0 : 1 + Math.max(...above.map((b) => walk(b, next)))
    depth.set(id, d)
    return d
  }
  for (const id of ids) walk(id, new Set())
  // A pure cycle leaves layer 0 empty (every member has a blocker); shift so the shallowest member is layer 0.
  const min = Math.min(...ids.map((id) => depth.get(id) ?? 0))
  if (min > 0) for (const [id, d] of depth) depth.set(id, d - min)
  return depth
}

/**
 * The project's graph from its rows. Only story and epic rows are nodes (a PR or env row is not an issue); done rows are nodes only
 * with `showDone`. A blocker ref the payload does not carry becomes a ghost node; one that exists but is hidden (done) is not open, so
 * it gets neither a ghost nor an edge. A story belongs to the epic its `epic` field names, else to the epic row listing it in `children`.
 */
export function buildDag(rows: readonly PageRow[], showDone = false): Dag {
  const issues = rows.filter((r) => r.kind === 'story' || r.kind === 'epic')
  const known = new Set(issues.map((r) => refOf(r.key)))
  const shown = issues.filter((r) => showDone || r.presentation.section !== 'done')
  const nodes: DagNode[] = shown.map((row) => ({ id: refOf(row.key), row }))
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const blockers = new Map<string, string[]>(nodes.map((n) => [n.id, []]))
  const unblocks = new Map<string, string[]>(nodes.map((n) => [n.id, []]))
  for (const row of shown) {
    const id = refOf(row.key)
    for (const { ref: blocker } of row.blockedBy) {
      if (blocker === id) continue
      if (!byId.has(blocker)) {
        if (known.has(blocker)) continue
        const ghost: DagNode = { id: blocker, row: null }
        nodes.push(ghost)
        byId.set(blocker, ghost)
        blockers.set(blocker, [])
        unblocks.set(blocker, [])
      }
      if (blockers.get(id)?.includes(blocker)) continue
      append(blockers, id, blocker)
      append(unblocks, blocker, id)
    }
  }
  const depth = layerDepths(
    nodes.map((n) => n.id),
    (id) => blockers.get(id) ?? [],
  )
  const epicRows = issues.filter((r) => r.kind === 'epic')
  const epicIds = new Set(epicRows.map((r) => refOf(r.key)))
  const hiddenEpics = new Map(epicRows.filter((r) => !byId.has(refOf(r.key))).map((r) => [refOf(r.key), r]))
  const listedUnder = new Map<string, string>()
  for (const epic of epicRows) for (const child of epic.children) if (!listedUnder.has(child.ref)) listedUnder.set(child.ref, refOf(epic.key))
  const epicOf = new Map<string, string>()
  for (const row of shown) {
    const id = refOf(row.key)
    if (row.kind === 'epic') {
      epicOf.set(id, id)
      continue
    }
    const named = row.epic === null ? undefined : refOf(row.epic.key)
    const home = named !== undefined && epicIds.has(named) ? named : listedUnder.get(id)
    epicOf.set(id, home ?? NO_EPIC)
  }
  return { nodes, byId, blockers, unblocks, depth, epicOf, hiddenEpics }
}

function reach(next: ReadonlyMap<string, readonly string[]>, id: string): Set<string> {
  const seen = new Set<string>()
  const queue = [id]
  for (let current = queue.pop(); current !== undefined; current = queue.pop()) {
    for (const n of next.get(current) ?? []) {
      if (seen.has(n)) continue
      seen.add(n)
      queue.push(n)
    }
  }
  seen.delete(id)
  return seen
}

/** Every row that transitively blocks `id`. */
export const upstream = (dag: Dag, id: string): Set<string> => reach(dag.blockers, id)

/** Every row that `id` transitively blocks. */
export const downstream = (dag: Dag, id: string): Set<string> => reach(dag.unblocks, id)



/**
 * A node's short label: `#N`, except a ref from a different repo than `near` (a node it is wired to) shows as `repo#N` so two repos'
 * `#5` stay apart.
 */
export function nodeLabel(id: string, near: string | undefined): string {
  const repo = (s: string): string | null => /^([^\s:/]+\/[^\s:/]+)#\d+$/.exec(s)?.[1] ?? null
  const own = repo(id)
  const other = near === undefined ? null : repo(near)
  if (own !== null && other !== null && own !== other) return `${own.split('/')[1] ?? own}#${refNumber(id) ?? ''}`
  return displayRef(id)
}

/** `#N` for an `owner/repo#N` ref, else the ref as given. */
export function displayRef(ref: string): string {
  const n = refNumber(ref)
  return n === null ? ref : `#${n}`
}

// --- Layered layout ---

export interface LayoutItem {
  id: string
  /** Layer from the top, 0-based. */
  row: number
  w: number
  h: number
}

export interface Box {
  x: number
  y: number
  w: number
  h: number
}

export interface Layout {
  boxes: Map<string, Box>
  width: number
  height: number
  /** Top edge of each row. */
  rowYs: number[]
}


const COL_GAP = 10
const PAD = 8

/**
 * Layered layout: each item sits in its row; row 0 keeps the given order, then each lower row is ordered by
 * and placed near the mean x of its blockers, and row 0 is reordered by the mean x of what it blocks. Three
 * passes settle a graph of this size. An edge between items in one row or running upward (a cycle) is drawn
 * but does not steer the order.
 */
export function layoutLayers(items: readonly LayoutItem[], edges: readonly DagEdge[], opts: { vgap?: number; top?: number } = {}): Layout {
  const vgap = opts.vgap ?? 36
  const top = opts.top ?? 24
  if (items.length === 0) return { boxes: new Map(), width: 0, height: 0, rowYs: [] }
  const byId = new Map(items.map((i) => [i.id, i]))
  const rowCount = Math.max(...items.map((i) => i.row)) + 1
  let rows: LayoutItem[][] = Array.from({ length: rowCount }, () => [])
  for (const i of items) rows[i.row]?.push(i)
  const parents = new Map<string, string[]>()
  const children = new Map<string, string[]>()
  for (const e of edges) {
    const a = byId.get(e.from)
    const b = byId.get(e.to)
    if (a === undefined || b === undefined || a.row >= b.row) continue
    append(parents, e.to, e.from)
    append(children, e.from, e.to)
  }
  const x = new Map<string, number>()
  const mean = (ids: readonly string[] | undefined): number | null => {
    let sum = 0
    let n = 0
    for (const id of ids ?? []) {
      const left = x.get(id)
      const item = byId.get(id)
      if (left === undefined || item === undefined) continue
      sum += left + item.w / 2
      n += 1
    }
    return n === 0 ? null : sum / n
  }
  const sortBy = (row: readonly LayoutItem[], key: (id: string) => number | null): LayoutItem[] =>
    [...row].sort((p, q) => (key(p.id) ?? FAR) - (key(q.id) ?? FAR))
  const pack = (row: readonly LayoutItem[], want: (id: string) => number | null): void => {
    let cursor = 0
    for (const item of row) {
      const center = want(item.id)
      const left = Math.max(cursor, center === null ? cursor : center - item.w / 2)
      x.set(item.id, left)
      cursor = left + item.w + COL_GAP
    }
  }
  const lower = (): void => {
    rows = rows.map((row, r) => {
      if (r === 0) return row
      const ordered = sortBy(row, (id) => mean(parents.get(id)))
      pack(ordered, (id) => mean(parents.get(id)))
      return ordered
    })
  }
  pack(rows[0] ?? [], () => null)
  for (let pass = 0; pass < 3; pass += 1) {
    lower()
    const ordered = sortBy(rows[0] ?? [], (id) => mean(children.get(id)))
    pack(ordered, () => null)
    rows[0] = ordered
  }
  lower()
  const rowYs: number[] = []
  let y = top
  for (const row of rows) {
    rowYs.push(y)
    y += Math.max(0, ...row.map((i) => i.h)) + vgap
  }
  const boxes = new Map<string, Box>()
  let width = 0
  for (const item of items) {
    const box = { x: (x.get(item.id) ?? 0) + PAD, y: rowYs[item.row] ?? top, w: item.w, h: item.h }
    boxes.set(item.id, box)
    width = Math.max(width, box.x + box.w + PAD)
  }
  return { boxes, width, height: y - vgap + 12, rowYs }
}

/** An SVG path from the bottom of `a` to the top of `b`; two boxes in one row get a loop under them. */
export function edgePath(a: Box, b: Box): string {
  const x1 = a.x + a.w / 2
  const y1 = a.y + a.h
  const x2 = b.x + b.w / 2
  if (Math.abs(a.y - b.y) < 5) {
    const loop = y1 + 38
    return `M${x1} ${y1}C${x1} ${loop},${x2} ${loop},${x2} ${y1}`
  }
  const dy = Math.max(24, (b.y - y1) / 2)
  return `M${x1} ${y1}C${x1} ${y1 + dy},${x2} ${b.y - dy},${x2} ${b.y}`
}

// --- Epic map ---







// --- Story graph ---


