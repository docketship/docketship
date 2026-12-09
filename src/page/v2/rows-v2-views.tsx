import { useId, useMemo, useState, type JSX, type KeyboardEvent } from 'react'
import type { PageRow } from '../../core/page-rows-types.js'
import { buildDag, displayRef, downstream, edgePath, layoutLayers, nodeLabel, upstream, type Box, type DagEdge } from '../dag.js'
import type { Block } from '../page-state.js'
import { isWebUrl, rowTone } from '../row-format.js'
import { repoOfKey } from '../repo-filter.js'
import { byEpicGroups, displayId, type EpicGroup, type SortSpec } from '../rows-model.js'
import type { GroupBy } from '../view-pref.js'
import { MONO, st } from './frame.js'
import { dependencyCycles } from './rows-v2-model.js'
import './rows-v2-views.css'

// The GROUP control of /v2 Rows (STATE / EPIC / DEPS, and the FLOW chip) and the Epic and Deps bodies, as drawn in `reqts/mockups/v2-subpages/rows-views.html`.
// The data is the current page's: `byEpicGroups` for the epic headers, `buildDag` for the dependency graph.

const GROUPS: ReadonlyArray<{ value: GroupBy; text: string }> = [
  { value: 'state', text: 'STATE' },
  { value: 'epic', text: 'EPIC' },
  { value: 'deps', text: 'DEPS' },
]

export function GroupControl({ groupBy, flow, onGroup, onFlow }: { groupBy: GroupBy; flow: boolean; onGroup: (value: GroupBy) => void; onFlow: (on: boolean) => void }): JSX.Element {
  return (
    <>
      <span className="v2-cap" style={st('margin-left: 6px')}>GROUP</span>
      <span className="v2-seg" role="group" aria-label="Group by">
        {GROUPS.map((g) => (
          <button key={g.value} type="button" aria-pressed={!flow && groupBy === g.value} data-groupby={g.value} onClick={() => onGroup(g.value)}>{g.text}</button>
        ))}
      </span>
      <button type="button" className="v2-chip" aria-pressed={flow} title="Show the story lifecycle: flow, stuck stories and the stage board" onClick={() => onFlow(!flow)}>FLOW</button>
    </>
  )
}

// --- Epic ---

function EpicRow({ row }: { row: PageRow }): JSX.Element {
  const id = displayId(row)
  const sub = row.presentation.label
  return (
    <div className="v2-erow" data-testid="v2-epic-row">
      <span style={st(`font-family: ${MONO}; font-size: 12px`)}>{isWebUrl(row.url) ? <a href={row.url} target="_blank" rel="noreferrer">{id}</a> : id}</span>
      <span style={st('min-width: 0')}>
        <span className="v2-ell" style={st('font-weight: 600')}>{row.title}</span>
        <span className="v2-ell" style={st('font-size: 12px; color: var(--v2-muted)')}>{sub}</span>
      </span>
    </div>
  )
}

function EpicHeader({ group }: { group: EpicGroup }): JSX.Element {
  const running = group.rows.filter((e) => e.row.presentation.section === 'running').length
  const open = group.rows.length - running
  const total = group.rows.length + group.done
  const progress = [`${group.done}/${total} done`]
  if (running > 0) progress.push(`${running} running`)
  const none = group.epic === ''
  return (
    <div style={st(`opacity: ${group.finished ? 0.55 : 1}`)} data-testid="v2-epic-header" data-finished={group.finished ? 'true' : undefined}>
      <div className="v2-ehead">
        {group.handle === null ? null : <span className="v2-chip v2-handle">{group.handle}</span>}
        {group.issue === null ? null : <span style={st(`font-family: ${MONO}; font-size: 12px; color: var(--v2-muted)`)}>{group.url === null ? `#${group.issue}` : <a href={group.url} target="_blank" rel="noreferrer">{`#${group.issue}`}</a>}</span>}
        <span className="v2-ell" style={st('font-weight: 600')}>{none ? 'Rows without an epic' : group.title}</span>
        <span style={st('flex-grow: 1')} />
        <span style={st(`font-family: ${MONO}; font-size: 11px; color: var(--v2-muted); white-space: nowrap`)}>{none ? `${group.rows.length} rows` : progress.join(' · ')}</span>
      </div>
      {none ? null : (
        <div className="v2-ebar" data-testid="v2-epic-bar" aria-hidden="true">
          <i style={st(`flex: ${group.done}; background: var(--v2-green-text)`)} />
          <i style={st(`flex: ${running}; background: var(--v2-amber-fill)`)} />
          <i style={st(`flex: ${open}`)} />
        </div>
      )}
    </div>
  )
}

interface EpicShown {
  key: string
  group: EpicGroup
}

/**
 * One header per epic with its rows below; rows with no epic gather under one "Rows without an epic" header, whatever project they come from. `keep` is the page's repo, text and URL filter for a row.
 * An epic with no row left shows only when it is finished (it has done stories), nothing narrows the page (`narrowed` is false) and its repo is in view (`includeRepo`).
 */
export function EpicBody({ blocks, sort, keep, includeRepo, narrowed }: { blocks: readonly Block[]; sort: SortSpec | null; keep: (row: PageRow) => boolean; includeRepo: (repo: string) => boolean; narrowed: boolean }): JSX.Element {
  const shown = useMemo(() => {
    const withEpic: EpicShown[] = []
    const without: EpicGroup[] = []
    for (const block of blocks) {
      for (const g of byEpicGroups(block.rows, block.sections, sort)) {
        const rows = g.rows.filter((e) => keep(e.row))
        if (g.epic === '') {
          if (rows.length > 0) without.push({ ...g, rows })
          continue
        }
        const epicRepo = block.rows.find((r) => r.key === g.epic)?.repo ?? g.rows[0]?.row.repo ?? repoOfKey(g.epic)
        if (rows.length > 0 || (g.done > 0 && !narrowed && includeRepo(epicRepo))) withEpic.push({ key: `${block.project}\n${g.epic}`, group: { ...g, rows } })
      }
    }
    const first = without[0]
    return first === undefined ? withEpic : [...withEpic, { key: 'no-epic', group: { ...first, rows: without.flatMap((g) => g.rows), done: without.reduce((n, g) => n + g.done, 0) } }]
  }, [blocks, sort, keep, includeRepo, narrowed])
  if (shown.length === 0) return <div className="v2-cap" style={st('padding: 14px 0')}>No rows in this view.</div>
  return (
    <div data-testid="v2-epics">
      {shown.map(({ key, group: g }) => (
        <div key={key} style={st('margin-top: 14px')}>
          <EpicHeader group={g} />
          {g.rows.map((e) => <EpicRow key={e.row.key} row={e.row} />)}
        </div>
      ))}
    </div>
  )
}

// --- Deps ---

const CARD_W = 200
const CARD_H = 72
const NO_IDS: ReadonlySet<string> = new Set()
const TAG: Record<string, string> = { ready: 'READY', running: 'RUNNING', blocked: 'BLOCKED', 'needs-input': 'ASKING', verify: 'VERIFY', stale: 'STALE', deferred: 'HELD', proposed: 'PROPOSED', snoozed: 'SNOOZED', done: 'DONE' }

interface Arrow extends DagEdge {
  kind: 'direct' | 'secondary'
}

/** Cards by depth with an arrow from each blocker to the story it blocks: solid for the deepest blocker, dashed for the others. A tap highlights the chain. */
export function DepsBody({ rows }: { rows: readonly PageRow[] }): JSX.Element {
  const markId = useId().replace(/[^A-Za-z0-9_-]/g, '')
  const [showDone, setShowDone] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const dag = useMemo(() => buildDag(rows, showDone), [rows, showDone])
  const arrows = useMemo(() => {
    const list: Arrow[] = []
    for (const [to, from] of dag.blockers) {
      const deepest = [...from].sort((a, b) => (dag.depth.get(b) ?? 0) - (dag.depth.get(a) ?? 0))[0]
      for (const f of from) list.push({ from: f, to, kind: f === deepest ? 'direct' : 'secondary' })
    }
    return list
  }, [dag])
  const cycles = useMemo(() => dependencyCycles(dag.blockers), [dag])
  // The cycle each node sits in; an arrow is a cycle's own when both ends sit in the same one.
  const cycleOf = useMemo(() => new Map(cycles.flatMap((members, i) => members.map((id): [string, number] => [id, i]))), [cycles])
  const layout = useMemo(() => layoutLayers(dag.nodes.map((n) => ({ id: n.id, row: dag.depth.get(n.id) ?? 0, w: CARD_W, h: CARD_H })), arrows, { vgap: 64, top: 2 }), [dag, arrows])
  const sel = selected !== null && dag.byId.has(selected) ? selected : null
  const up = useMemo(() => (sel === null ? NO_IDS : upstream(dag, sel)), [dag, sel])
  const down = useMemo(() => (sel === null ? NO_IDS : downstream(dag, sel)), [dag, sel])
  const toggle = (id: string): void => setSelected((prev) => (prev === id ? null : id))
  const onKey = (id: string) => (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return
    e.preventDefault()
    toggle(id)
  }
  const inChain = (from: string, to: string): boolean => sel !== null && (((from === sel || down.has(from)) && down.has(to)) || ((to === sel || up.has(to)) && up.has(from)))
  const box = (id: string): Box | undefined => layout.boxes.get(id)

  return (
    <div data-testid="v2-deps">
      <div style={st('display: flex; justify-content: space-between; align-items: center; margin-top: 14px; gap: 10px')}>
        <span className="v2-cap">ROW 0 = NO BLOCKERS · EACH ROW BELOW WAITS ON THE ROW ABOVE</span>
        <button type="button" className="v2-chip" aria-pressed={showDone} onClick={() => setShowDone((d) => !d)}>SHOW DONE</button>
      </div>
      {cycles.length === 0 ? null : (
        <div role="status" data-testid="v2-dep-cycles" style={st('margin-top: 10px; font-size: 12px; color: var(--v2-red-text)')}>
          {`${cycles.length === 1 ? 'A dependency cycle' : `${cycles.length} dependency cycles`}: each story waits on another in the loop, so none can start. ${cycles.map((members) => members.join(' ↔ ')).join('; ')}`}
        </div>
      )}
      {dag.nodes.length === 0 ? <div className="v2-cap" style={st('padding: 14px 0')}>No open stories or epics.</div> : null}
      <div className="v2-dagwrap">
        <div className="v2-dag" style={st(`position: relative; width: ${layout.width}px; height: ${layout.height}px; margin-top: 10px`)}>
          <svg width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`} style={st('position: absolute; left: 0; top: 0')} aria-hidden="true">
            <defs>
              <marker id={`ah-${markId}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="var(--v2-text)" /></marker>
              <marker id={`ah2-${markId}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="var(--v2-faint)" /></marker>
            </defs>
            {arrows.map((a) => {
              const from = box(a.from)
              const to = box(a.to)
              if (from === undefined || to === undefined) return null
              const direct = a.kind === 'direct'
              const hl = inChain(a.from, a.to)
              const looped = cycleOf.has(a.from) && cycleOf.get(a.from) === cycleOf.get(a.to)
              return (
                <path
                  key={`${a.from}->${a.to}`}
                  data-testid="v2-dep-arrow"
                  data-kind={a.kind}
                  data-edge={`${a.from}->${a.to}`}
                  data-cycle={looped ? 'true' : undefined}
                  d={edgePath(from, to)}
                  fill="none"
                  stroke={looped ? 'var(--v2-red-text)' : direct ? 'var(--v2-text)' : 'var(--v2-faint)'}
                  strokeWidth={direct ? 1.5 : 1.2}
                  strokeDasharray={direct ? undefined : '4 3'}
                  markerEnd={`url(#${direct ? 'ah' : 'ah2'}-${markId})`}
                  opacity={sel !== null && !hl ? 0.25 : 1}
                />
              )
            })}
          </svg>
          {dag.nodes.map((n) => {
            const b = box(n.id)
            if (b === undefined) return null
            const blockers = dag.blockers.get(n.id) ?? []
            const unblocks = (dag.unblocks.get(n.id) ?? []).length
            const tone = n.row === null ? null : rowTone(n.row)
            const waits = blockers.length > 0
            const looped = cycleOf.has(n.id)
            const tag = looped ? 'CYCLE' : n.row === null ? 'NOT OPEN' : waits ? 'BLOCKED' : (TAG[tone ?? 'ready'] ?? '')
            const chain = up.has(n.id) ? 'up' : down.has(n.id) ? 'down' : undefined
            const dimmed = sel !== null && n.id !== sel && chain === undefined
            return (
              <div
                key={n.id}
                className="v2-dc"
                role="button"
                tabIndex={0}
                aria-pressed={n.id === sel}
                data-testid="v2-dep-card"
                data-node-id={n.id}
                data-chain={chain}
                data-blocked={waits ? 'true' : undefined}
                data-cycle={looped ? 'true' : undefined}
                data-selected={n.id === sel ? 'true' : undefined}
                style={st(`left: ${b.x}px; top: ${b.y}px; width: ${b.w}px; height: ${b.h}px; ${dimmed ? 'opacity: 0.4' : ''}`)}
                title={n.row === null ? n.id : `${n.id}: ${n.row.title}`}
                onClick={() => toggle(n.id)}
                onKeyDown={onKey(n.id)}
              >
                <div style={st('display: flex; justify-content: space-between; align-items: baseline')}>
                  <b style={st(`font-family: ${MONO}; font-size: 12px`)}>{nodeLabel(n.id, blockers[0])}</b>
                  <span className="v2-tag" style={st(`color: ${looped ? 'var(--v2-red-text)' : waits ? 'var(--v2-amber-text)' : 'var(--v2-faint)'}`)}>{tag}</span>
                </div>
                <div className="v2-ell" style={st('font-weight: 600; margin: 2px 0')}>{n.row === null ? `${displayRef(n.id)} is not in the open rows` : n.row.title}</div>
                <div className="v2-cap">{[n.row?.kind === 'epic' ? 'EPIC' : '', waits ? `WAITS ON ${blockers.length}` : unblocks > 0 ? `UNBLOCKS ${unblocks}` : tone === 'running' ? 'RUNNING' : ''].filter((t) => t !== '').join(' · ')}</div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
