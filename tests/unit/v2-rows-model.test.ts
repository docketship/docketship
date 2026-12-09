// docketship#5082: the /v2 Rows page's view model: sections, signal, age, buttons and the step line.
import { describe, expect, it } from 'vitest'
import type { PageRow } from '../../src/core/page-rows-types.js'
import type { ActionOp, Presentation } from '../../src/core/model.js'
import { buildSections, rowMatchesFilter } from '../../src/page/rows-model.js'
import { ageCell, buttonLabel, dependencyCycles, rowButtons, rowsV2View, signalMarks, updatedText, type ListedEntry } from '../../src/page/v2/rows-v2-model.js'
import { makeHealth, makeRow, needs, working } from '../helpers/page-row.js'
import './../helpers/test-owner.js'

const NOW = '2026-12-01T12:00:00.000Z'
const ago = (days: number): string => new Date(Date.parse(NOW) - days * 86_400_000).toISOString()

const present = (row: PageRow, over: Partial<Presentation>): PageRow => ({ ...row, presentation: { ...row.presentation, ...over } })
const blocked = (n: number, over: Partial<PageRow> = {}): PageRow => present(makeRow({ n, state: needs('answer'), over: { filedAt: ago(n), updatedAt: ago(n), ...over } }), { primary: 'answer', actions: [{ op: 'answer' }, { op: 'thread-on-this' }, { op: 'snooze' }] })

const listed = (rows: PageRow[]): ListedEntry[] => buildSections(rows).flatMap((s) => s.rows.map((entry) => ({ list: s.id, entry })))
const all = { needsMe: false, filter: '', oldestFirst: true, includeRepo: () => true }

describe('rowsV2View', () => {
  const rows = [blocked(3), blocked(9), blocked(5), makeRow({ n: 20, state: working }), makeRow({ n: 21 })]

  it('groups the lists into Blocked on you, Running and Ready to start, and counts each', () => {
    const view = rowsV2View(listed(rows), { ...all, needsMe: true })
    expect(view.sections.map((s) => s.id)).toEqual(['blocked', 'running', 'ready'])
    expect(view.counts).toMatchObject({ blocked: 3, running: 1, ready: 1 })
  })

  it('orders each section oldest move first, or newest first when asked', () => {
    const numbers = (oldestFirst: boolean): number[] => rowsV2View(listed(rows), { ...all, needsMe: true, oldestFirst }).sections[0]?.entries.map((e) => e.row.number) ?? []
    expect(numbers(true)).toEqual([9, 5, 3])
    expect(numbers(false)).toEqual([3, 5, 9])
  })

  it('sorts by the last move, not by the filing date', () => {
    const older = blocked(1, { filedAt: ago(2), updatedAt: ago(30) })
    const newer = blocked(2, { filedAt: ago(40), updatedAt: ago(1) })
    const first = rowsV2View(listed([newer, older]), { ...all, needsMe: true }).sections[0]?.entries[0]
    expect(first?.row.number).toBe(1)
  })

  it('adds a Waiting on others section with Needs me off, and none with it on', () => {
    const waiting = makeRow({ n: 30, state: { kind: 'idle', facts: { kind: 'blocked', refs: ['o/r#98'] }, t3: 'ok' } })
    expect(rowsV2View(listed([...rows, waiting]), { ...all, needsMe: true }).sections.map((s) => s.id)).not.toContain('other')
    const off = rowsV2View(listed([...rows, waiting]), all)
    expect(off.sections.map((s) => s.id)).toContain('other')
    expect(off.counts.other).toBe(1)
  })

  it('narrows by the text filter without changing the counts, and by the repo filter', () => {
    const view = rowsV2View(listed([blocked(3, { title: 'alpha card' }), blocked(4, { title: 'beta card' })]), { ...all, needsMe: true, filter: 'alpha' })
    expect(view.sections[0]?.entries).toHaveLength(1)
    expect(view.counts.blocked).toBe(2)
    expect(rowsV2View(listed(rows), { ...all, includeRepo: () => false }).counts.blocked).toBe(0)
  })

  it('counts the blocked rows that carry the stale annotation', () => {
    const stale = blocked(7)
    const view = rowsV2View(listed([{ ...stale, annotations: { ...stale.annotations, stale: { since: ago(9) } } }, blocked(8)]), { ...all, needsMe: true })
    expect(view.staleBlocked).toBe(1)
  })
})

describe('rowsV2View ordering (docketship#5458)', () => {
  const undated = (n: number): PageRow => blocked(n, { filedAt: null, updatedAt: null })
  const high = (n: number): PageRow => present(blocked(n), { label: 'HIGH: pick the destination now' })
  const numbers = (rows: PageRow[], oldestFirst: boolean): number[] => rowsV2View(listed(rows), { ...all, needsMe: true, oldestFirst }).sections[0]?.entries.map((e) => e.row.number) ?? []

  it('keeps a row with no timestamp last in the oldest-first order', () => {
    expect(numbers([undated(1), blocked(2), blocked(9)], true)).toEqual([9, 2, 1])
  })

  it('keeps a row with no timestamp last in the newest-first order', () => {
    expect(numbers([undated(1), blocked(2), blocked(9)], false)).toEqual([2, 9, 1])
  })

  it('orders two rows with no timestamp by their number, not by an unstable comparison', () => {
    expect(numbers([undated(8), undated(3), blocked(2)], true)).toEqual([2, 3, 8])
    expect(numbers([undated(8), undated(3), blocked(2)], false)).toEqual([2, 3, 8])
  })

  it('pins a HIGH: row above older rows in Blocked on you, in both orders', () => {
    expect(numbers([blocked(9), blocked(5), high(2)], true)).toEqual([2, 9, 5])
    expect(numbers([blocked(9), blocked(5), high(2)], false)).toEqual([2, 5, 9])
  })

  it('pins HIGH: rows only in Blocked on you', () => {
    const ready = present(makeRow({ n: 21, over: { filedAt: ago(1), updatedAt: ago(1) } }), { label: 'HIGH: ready' })
    const view = rowsV2View(listed([ready, makeRow({ n: 22, over: { filedAt: ago(30), updatedAt: ago(30) } })]), all)
    expect(view.sections.find((s) => s.id === 'ready')?.entries.map((e) => e.row.number)).toEqual([22, 21])
  })
})

describe('signalMarks', () => {
  const health = makeHealth()
  it('reads STALE first, then NEW for a row never acknowledged', () => {
    const base = blocked(7)
    const row = { ...base, annotations: { ...base.annotations, stale: { since: '2026-11-20T00:00:00.000Z' } } }
    const marks = signalMarks(row, new Map(), health, NOW)
    expect(marks.map((m) => m.label)).toEqual(['STALE', 'NEW'])
    expect(marks[0]).toMatchObject({ tone: 'amber', title: 'No change since 2026-11-20' })
  })
  it('shows nothing for an acknowledged row', () => {
    const row = blocked(7)
    expect(signalMarks(row, new Map([[`${row.project}:${row.key}`, 'needs-you:answer']]), health, NOW)).toEqual([])
  })
})

describe('ageCell', () => {
  it('buckets a filed row and marks a week or more hot', () => {
    expect(ageCell(blocked(1, { filedAt: ago(21) }), 'blocked', NOW)).toEqual({ text: '3w', hot: true })
    expect(ageCell(blocked(1, { filedAt: ago(5) }), 'blocked', NOW)).toEqual({ text: '5d', hot: false })
  })
  it('counts a running row from its thread start in whole minutes', () => {
    const row = makeRow({ n: 2, state: working, over: { threadStartedAt: new Date(Date.parse(NOW) - 12 * 60_000).toISOString() } })
    expect(ageCell(row, 'running', NOW)).toEqual({ text: '12m', hot: false })
  })
})

describe('rowButtons', () => {
  it('uses the primary as the first button and the thread-on-this action as Discuss', () => {
    const { first, discuss } = rowButtons(blocked(1))
    expect(first?.op).toBe('answer')
    expect(discuss?.op).toBe('thread-on-this')
  })
  it('falls back to Open when the row has no primary, never to Snooze', () => {
    const row = present(makeRow({ n: 2, state: working }), { primary: undefined, actions: [{ op: 'snooze' }, { op: 'open' }, { op: 'thread-on-this' }] })
    expect(rowButtons(row).first?.op).toBe('open')
  })
  it('leaves a text-needing primary out of the cell (the menu links to the current page)', () => {
    const row = present(makeRow({ n: 3 }), { primary: 'reply', actions: [{ op: 'reply' }, { op: 'thread-on-this' }] })
    expect(rowButtons(row).first).toBeNull()
  })
  it('names the mockup words for open, answer, settle and thread-on-this', () => {
    const row = blocked(1)
    const label = (op: ActionOp): string => buttonLabel(row, op)
    expect([label('open'), label('answer'), label('settle'), label('thread-on-this')]).toEqual(['Open thread', 'Answer questions', 'Mark done', 'Discuss'])
  })
})

describe('updatedText', () => {
  it('reads seconds, minutes and hours since the rows were read', () => {
    expect(updatedText(ago(4 / 86_400), NOW)).toBe('UPDATED 4 S AGO')
    expect(updatedText(new Date(Date.parse(NOW) - 180_000).toISOString(), NOW)).toBe('UPDATED 3 M AGO')
    expect(updatedText(null, NOW)).toBe('NOT UPDATED YET')
  })
})

describe('dependencyCycles (docketship#5458)', () => {
  const graph = (edges: Record<string, string[]>): Map<string, string[]> => new Map(Object.entries(edges))

  it('finds no cycle in a chain', () => {
    expect(dependencyCycles(graph({ a: [], b: ['a'], c: ['b', 'a'] }))).toEqual([])
  })

  it('names the members of a two-node cycle once, sorted', () => {
    expect(dependencyCycles(graph({ b: ['a'], a: ['b'], c: [] }))).toEqual([['a', 'b']])
  })

  it('finds a three-node cycle and a separate two-node cycle, and leaves a node that only hangs off a cycle out', () => {
    const cycles = dependencyCycles(graph({ a: ['c'], b: ['a'], c: ['b'], x: ['y'], y: ['x'], tail: ['a'] }))
    expect(cycles).toEqual([['a', 'b', 'c'], ['x', 'y']])
  })

  it('ignores a blocker that is not a node of the graph', () => {
    expect(dependencyCycles(graph({ a: ['ghost'] }))).toEqual([])
  })
})

describe('rowMatchesFilter loose search (docketship#5466)', () => {
  const row = (title: string, over: Partial<PageRow> = {}): PageRow => makeRow({ n: 7, over: { title, ...over } })

  it('ignores case and punctuation: `auth login` finds `auth-login` and the reverse', () => {
    expect(rowMatchesFilter(row('Fix auth-login redirect'), 'auth login')).toBe(true)
    expect(rowMatchesFilter(row('Fix auth login redirect'), 'auth-login')).toBe(true)
    expect(rowMatchesFilter(row('Fix AUTH-Login redirect'), 'Auth Login')).toBe(true)
    expect(rowMatchesFilter(row('Fix docket-ship redirect'), 'docket ship')).toBe(true)
  })

  it('tolerates a one-letter typo: `lgoin` finds `login`, a missing, an extra and a wrong letter too', () => {
    expect(rowMatchesFilter(row('Fix login redirect'), 'lgoin')).toBe(true)
    expect(rowMatchesFilter(row('Fix login redirect'), 'logn')).toBe(true)
    expect(rowMatchesFilter(row('Fix login redirect'), 'loggin')).toBe(true)
    expect(rowMatchesFilter(row('Fix login redirect'), 'lagin')).toBe(true)
  })

  it('does not match a query two edits away', () => {
    expect(rowMatchesFilter(row('Fix login redirect'), 'lgion')).toBe(false)
    expect(rowMatchesFilter(row('Fix login redirect'), 'zzzzz')).toBe(false)
  })

  it('keeps the subsequence match (`pkr` finds `picker`) and the whole PR number match', () => {
    expect(rowMatchesFilter(row('The picker page'), 'pkr')).toBe(true)
    const pr = makeRow({ n: 397, kind: 'pr', over: { title: 'x' } })
    expect(rowMatchesFilter(pr, '397')).toBe(true)
    expect(rowMatchesFilter(pr, '#397')).toBe(true)
  })

  it('matches the repo, the epic code and the state label', () => {
    expect(rowMatchesFilter(row('Zed', { repo: 'acme/widgets' }), 'widgets')).toBe(true)
    expect(rowMatchesFilter(row('Zed', { repo: 'acme/widgets' }), 'acme/widgets')).toBe(true)
    expect(rowMatchesFilter(row('Zed', { epicCode: 'MIRROR' }), 'mirror')).toBe(true)
    expect(rowMatchesFilter(row('Zed', { epicCode: 'MIRROR' }), 'mirrro')).toBe(true)
    const r = row('Zed')
    expect(rowMatchesFilter(r, r.presentation.label)).toBe(true)
    expect(rowMatchesFilter(row('Zed', { epicCode: 'MIRROR' }), 'pineapple')).toBe(false)
  })

  it('treats a punctuation-only query as blank', () => {
    expect(rowMatchesFilter(row('Zed'), ' - ')).toBe(true)
  })
})
