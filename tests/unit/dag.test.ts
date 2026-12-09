import { describe, expect, it } from 'vitest'
import type { RowState } from '../../src/core/model.js'
import { buildDag, displayRef, downstream, layerDepths, layoutLayers, nodeLabel, upstream } from '../../src/page/dag.js'














import type { PageRow } from '../../src/core/page-rows-types.js'
import { makeRow, ready } from '../helpers/page-row.js'

// Names stand for issue numbers in repo o/r, so a test reads like the graph it draws.
const NUMBERS: Record<string, number> = { EP: 1, E1: 2, E2: 3, A: 10, B: 11, C: 12, D: 13, N: 14, X: 15, Y: 16, gone: 99 }
const num = (name: string): number => NUMBERS[name] ?? 0
const ref = (name: string): string => `o/r#${num(name)}`

type Status = 'ready' | 'blocked' | 'done'
const STATES: Record<Status, RowState> = {
  ready,
  blocked: { kind: 'idle', facts: { kind: 'blocked', refs: ['o/r#98'] }, t3: 'ok' },
  done: { kind: 'idle', facts: { kind: 'closed', how: 'done', reviewItems: [] }, t3: 'ok' },
}

interface Over {
  status?: Status
  /** The epic the story names; `null` for none. Default `EP`. */
  epic?: string | null
  after?: string[]
  children?: string[]
}

const issueRefs = (names: string[] = []) => names.map((n) => ({ ref: ref(n), state: 'open' as const }))

function story(name: string, over: Over = {}): PageRow {
  const epic = over.epic === undefined ? 'EP' : over.epic
  return makeRow({
    n: num(name),
    state: STATES[over.status ?? 'blocked'],
    over: {
      title: name,
      blockedBy: issueRefs(over.after),
      epic: epic === null ? null : { key: `epic:${ref(epic)}`, title: `Epic ${epic}`, url: `https://github.com/o/r/issues/${num(epic)}` },
    },
  })
}

function epic(name: string, over: Over = {}): PageRow {
  return makeRow({ n: num(name), kind: 'epic', state: STATES[over.status ?? 'ready'], over: { title: `Epic ${name}`, blockedBy: issueRefs(over.after), children: issueRefs(over.children) } })
}

const ids = (names: string[]): string[] => names.map(ref)

describe('buildDag: nodes and edges', () => {
  it('hides done rows by default, and showDone adds the done rows back', () => {
    const rows = [epic('EP'), story('A', { status: 'done' }), story('B')]
    expect(buildDag(rows).nodes.map((n) => n.id)).toEqual(ids(['EP', 'B']))
    expect(buildDag(rows, true).nodes.map((n) => n.id)).toEqual(ids(['EP', 'A', 'B']))
  })

  it('leaves out rows that are not issues: a PR row and an env row are no node', () => {
    const rows = [story('B'), makeRow({ n: 20, kind: 'pr' }), makeRow({ n: 21, kind: 'env' })]
    expect(buildDag(rows).nodes.map((n) => n.id)).toEqual(ids(['B']))
  })

  it('draws an edge from each blocker to the row it blocks', () => {
    const dag = buildDag([epic('EP'), story('A', { status: 'ready' }), story('B', { after: ['A'] })])
    expect(dag.blockers.get(ref('B'))).toEqual(ids(['A']))
    expect(dag.unblocks.get(ref('A'))).toEqual(ids(['B']))
  })

  it('makes a ghost node for a blocker ref missing from the payload', () => {
    const dag = buildDag([epic('EP'), story('B', { after: ['gone'] })])
    expect(dag.byId.get(ref('gone'))).toEqual({ id: ref('gone'), row: null })
    expect(dag.blockers.get(ref('B'))).toEqual(ids(['gone']))
  })

  it('makes no ghost and no edge for a blocker that exists but is done, until showDone is on', () => {
    const rows = [epic('EP'), story('A', { status: 'done' }), story('B', { after: ['A'] })]
    const hidden = buildDag(rows)
    expect(hidden.byId.has(ref('A'))).toBe(false)
    expect(hidden.blockers.get(ref('B'))).toEqual([])
    const shown = buildDag(rows, true)
    expect(shown.blockers.get(ref('B'))).toEqual(ids(['A']))
  })

  it('ignores a row that names itself as a blocker', () => {
    const dag = buildDag([epic('EP'), story('A', { after: ['A'] })])
    expect(dag.blockers.get(ref('A'))).toEqual([])
    expect(dag.depth.get(ref('A'))).toBe(0)
  })

  it('files a story under the epic that lists it in children when the story names none', () => {
    const dag = buildDag([epic('E1', { children: ['A'] }), story('A', { epic: null })])
    expect(dag.epicOf.get(ref('A'))).toBe(ref('E1'))
  })

  it('files a story under the epic it names before any epic that lists it', () => {
    const dag = buildDag([epic('E1', { children: ['A'] }), epic('E2'), story('A', { epic: 'E2' })])
    expect(dag.epicOf.get(ref('A'))).toBe(ref('E2'))
  })
})

describe('buildDag: depth', () => {
  it('puts a row with no open blocker at depth 0 and every other row one below its deepest blocker', () => {
    const dag = buildDag([
      epic('EP'),
      story('A', { status: 'ready' }),
      story('B', { status: 'ready' }),
      story('C', { after: ['A'] }),
      story('D', { after: ['C', 'B'] }),
    ])
    expect(ids(['A', 'B', 'C', 'D']).map((id) => dag.depth.get(id))).toEqual([0, 0, 1, 2])
  })

  it('finishes on two rows that block each other and gives both a depth', () => {
    const dag = buildDag([epic('EP'), story('A', { after: ['B'] }), story('B', { after: ['A'] })])
    expect(Number.isInteger(dag.depth.get(ref('A')))).toBe(true)
    expect(Number.isInteger(dag.depth.get(ref('B')))).toBe(true)
    expect(dag.nodes.map((n) => n.id)).toEqual(ids(['EP', 'A', 'B']))
  })

  it('finishes on a three-row cycle', () => {
    const dag = buildDag([story('A', { after: ['C'] }), story('B', { after: ['A'] }), story('C', { after: ['B'] })])
    for (const id of ids(['A', 'B', 'C'])) expect(Number.isFinite(dag.depth.get(id))).toBe(true)
  })
})

describe('upstream and downstream', () => {
  const dag = buildDag([story('A'), story('B', { after: ['A'] }), story('C', { after: ['B'] }), story('X'), story('Y', { after: ['X', 'B'] })])

  it('upstream is every transitive blocker', () => {
    expect([...upstream(dag, ref('C'))].sort()).toEqual(ids(['A', 'B']).sort())
    expect([...upstream(dag, ref('Y'))].sort()).toEqual(ids(['A', 'B', 'X']).sort())
  })

  it('downstream is every transitive blocked row', () => {
    expect([...downstream(dag, ref('A'))].sort()).toEqual(ids(['B', 'C', 'Y']).sort())
  })

  it('a row in a cycle is not in its own chain', () => {
    const cyc = buildDag([story('A', { after: ['B'] }), story('B', { after: ['A'] })])
    expect([...upstream(cyc, ref('A'))]).toEqual(ids(['B']))
  })

})

describe('isStartable and nodeLabel', () => {



  it('displayRef shortens an owner/repo#N ref to #N and leaves other text alone', () => {
    expect(displayRef('o/r#12')).toBe('#12')
    expect(displayRef('not a ref')).toBe('not a ref')
  })

  it('nodeLabel names the repo only for a ref from another repo than its neighbour', () => {
    expect(nodeLabel('o/r#5', 'o/r#6')).toBe('#5')
    expect(nodeLabel('o/other#5', 'o/r#6')).toBe('other#5')
    expect(nodeLabel('o/other#5', undefined)).toBe('#5')
  })
})



describe('layoutLayers', () => {
  const item = (id: string, row: number) => ({ id, row, w: 100, h: 50 })

  it('places each row below the one before it', () => {
    const { boxes, rowYs } = layoutLayers([item('a', 0), item('b', 1), item('c', 2)], [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
    ])
    expect(rowYs[0]).toBeLessThan(rowYs[1] ?? 0)
    expect(rowYs[1]).toBeLessThan(rowYs[2] ?? 0)
    expect(boxes.get('c')?.y).toBe(rowYs[2])
  })

  it('never overlaps two boxes in one row', () => {
    const { boxes } = layoutLayers(
      [item('a', 0), item('b', 0), item('c', 0), item('d', 1), item('e', 1)],
      [
        { from: 'a', to: 'd' },
        { from: 'c', to: 'e' },
      ],
    )
    for (const row of [['a', 'b', 'c'], ['d', 'e']]) {
      const xs = row.map((id) => boxes.get(id)).sort((p, q) => (p?.x ?? 0) - (q?.x ?? 0))
      xs.slice(1).forEach((box, i) => expect(box?.x ?? 0).toBeGreaterThanOrEqual((xs[i]?.x ?? 0) + 100))
    }
  })

  it('orders the top row by the mean position of the children, so edges do not cross', () => {
    // a feeds the right-hand child and c feeds the left-hand one; input order a, b, c would cross.
    const { boxes } = layoutLayers(
      [item('a', 0), item('c', 0), item('x', 1), item('y', 1)],
      [
        { from: 'a', to: 'y' },
        { from: 'c', to: 'x' },
      ],
    )
    const left = (id: string) => boxes.get(id)?.x ?? 0
    expect(left('a') < left('c')).toBe(left('y') < left('x'))
  })

  it('reports the canvas size that contains every box', () => {
    const { boxes, width, height } = layoutLayers([item('a', 0), item('b', 0), item('c', 1)], [{ from: 'a', to: 'c' }])
    for (const box of boxes.values()) {
      expect(box.x + box.w).toBeLessThanOrEqual(width)
      expect(box.y + box.h).toBeLessThanOrEqual(height)
    }
  })

  it('finishes on a cycle whose members share a row', () => {
    const { boxes } = layoutLayers([item('a', 0), item('b', 0)], [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'a' },
    ])
    expect(boxes.size).toBe(2)
  })

  it('returns an empty layout for no items', () => {
    const layout = layoutLayers([], [])
    expect(layout.width).toBe(0)
    expect(layout.height).toBe(0)
    expect(layout.boxes.size).toBe(0)
  })
})

describe('layerDepths: cycles', () => {
  it('shifts a pure cycle so its shallowest member is layer 0', () => {
    const blockers: Record<string, string[]> = { A: ['B'], B: ['A'] }
    const depth = layerDepths(['A', 'B'], (id) => blockers[id] ?? [])
    expect(Math.min(...depth.values())).toBe(0)
    expect([...depth.values()].sort()).toEqual([0, 1])
  })

  it('leaves an acyclic graph untouched', () => {
    const blockers: Record<string, string[]> = { B: ['A'], C: ['B'] }
    const depth = layerDepths(['A', 'B', 'C'], (id) => blockers[id] ?? [])
    expect([depth.get('A'), depth.get('B'), depth.get('C')]).toEqual([0, 1, 2])
  })
})
