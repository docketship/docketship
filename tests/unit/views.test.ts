import { describe, expect, it } from 'vitest'
import type { PageEpicRef, PageRow } from '../../src/core/page-rows-types.js'
import { applyView, buildSections, epicChoices, type RowGroup, type ViewBlock } from '../../src/page/rows-model.js'
import { type ViewId } from '../../src/page/view-ids.js'
import { finished, makeRow, needs, working, type RowSpec } from '../helpers/page-row.js'

// VIEWS-1 (reqts/views.md): the six built-in views over one fixture graph, now over the server's rows (story #315).

const epicRef = (n: number, title: string): PageEpicRef => ({ key: `epic:o/r#${n}`, title, url: `https://github.com/o/r/issues/${n}` })
const E1 = epicRef(1, 'E1')
const E2 = epicRef(2, 'E2')
const E3 = epicRef(3, 'E3')

/** A row titled `name` in the epic `epic` of project `project`; `spec` picks its state and annotations. */
function row(project: string, epic: PageEpicRef, n: number, name: string, spec: RowSpec = {}): PageRow {
  return makeRow({ ...spec, n, over: { title: name, project, epic, ...spec.over } })
}

// A story whose last run errored: needs-you / fix (a held: data row sits in tidy, outside the Needs me and Fires views).
const fix = { kind: 'busy' as const, work: { kind: 'ended' as const, thread: { threadId: 'dk.abc.fix' }, ending: { kind: 'errored' as const, status: 'failed' as const }, draining: false }, facts: { kind: 'ready' as const } }
const inReview = { kind: 'idle' as const, facts: { kind: 'in-review' as const, prs: [{ repo: 'o/r', number: 9, url: 'https://github.com/o/r/pull/9' }] }, t3: 'ok' as const }
// A PR whose thread is working: the same work as a working story, under a PR's facts.
const prWorking = { ...working, facts: { kind: 'draft' as const } }

const rowsA: PageRow[] = [
  row('/a', E1, 3, 'ans', { state: needs('answer') }),
  row('/a', E1, 4, 'rev', { state: needs('review') }),
  row('/a', E1, 5, 'fix', { state: fix }),
  row('/a', E1, 6, 'pr', { kind: 'pr', state: prWorking }),
  row('/a', E1, 7, 'clo', { state: inReview }),
  row('/a', E1, 8, 'old', { annotations: { stale: { since: '2026-09-27T12:00:00.000Z' } } }),
  row('/a', E1, 9, 'fresh'),
  row('/a', E2, 20, 'done', { state: finished }),
  row('/a', E2, 21, 'snz', { annotations: { snoozed: { until: null } } }),
  row('/a', E2, 22, 'run', { state: working }),
]
const rowsB: PageRow[] = [row('/b', E3, 30, 'nrev', { state: needs('review'), annotations: { new: true } })]

const block = (project: string, rows: PageRow[]): ViewBlock => ({ project, rows, sections: buildSections(rows) })
const blocks = [block('/a', rowsA), block('/b', rowsB)]

const titlesOf = (g: RowGroup): string[] => g.rows.map((e) => e.row.title)

function run(id: ViewId, epic: string | null = null, sort: Parameters<typeof applyView>[2]['sort'] = null, over: readonly ViewBlock[] = blocks): [string, string[]][] {
  return applyView(id, over, { epic, sort }).map((g) => [g.title, titlesOf(g)])
}

describe('applyView (VIEWS-1)', () => {

  it('Needs me: the Blocked on you rows in one group (a fix row is in Send back to Claude, not here), a New row among them', () => {
    expect(run('needs-me')).toEqual([['Blocked on you', ['ans', 'rev', 'nrev']]])
  })

  it('Everything: all rows except Done and Snoozed, by project then epic', () => {
    expect(run('everything')).toEqual([
      ['a · E1', ['ans', 'rev', 'old', 'fresh', 'fix', 'pr', 'clo']],
      ['a · E2', ['run']],
      ['b · E3', ['nrev']],
    ])
  })

  it('PRs: PR rows and stories in review, by section', () => {
    expect(run('prs')).toEqual([
      ['Claude working', ['pr']],
      ['Waiting', ['clo']],
    ])
  })

  it('Fires: the Send back to Claude rows, by project', () => {
    expect(run('fires')).toEqual([['a', ['fix']]])
  })

  it('Stale: rows the server marked stale, by project; a ready story stays out, however long it has been ready', () => {
    expect(run('stale')).toEqual([['a', ['old']]])
  })

  it('One epic: the chosen epic minus Done, by section; no epic chosen shows nothing', () => {
    expect(run('one-epic', '/a\nepic:o/r#1')).toEqual([
      ['Blocked on you', ['ans', 'rev']],
      ['Ready to start', ['old', 'fresh']],
      ['Send back to Claude', ['fix']],
      ['Claude working', ['pr']],
      ['Waiting', ['clo']],
    ])
    // Spec: One epic drops only Done, so a Snoozed row stays (in the Waiting list).
    expect(run('one-epic', '/a\nepic:o/r#2')).toEqual([
      ['Claude working', ['run']],
      ['Waiting', ['snz']],
    ])
    expect(run('one-epic', null)).toEqual([])
  })

  it('sorts rows inside each group with the column sort', () => {
    expect(run('needs-me', null, { key: 'id', dir: 'desc' }).at(-1)).toEqual(['Blocked on you', ['nrev', 'rev', 'ans']])
  })

  it('epicChoices lists each epic once, in row order, scoped by project', () => {
    expect(epicChoices(blocks)).toEqual([
      { key: '/a\nepic:o/r#1', label: 'a · E1' },
      { key: '/a\nepic:o/r#2', label: 'a · E2' },
      { key: '/b\nepic:o/r#3', label: 'b · E3' },
    ])
  })
})

describe('applyView chain joins (VIEWS-1)', () => {
  const link = (ref: string) => [{ ref, state: 'open' as const }]

  it('a chain member whose predecessor the view drops does not join upward', () => {
    const chained = [
      row('/c', E1, 1, 'head'),
      row('/c', E1, 2, 'tail', { annotations: { stale: { since: '2026-09-27T12:00:00.000Z' } }, over: { blockedBy: link('o/r#1') } }),
    ]
    const own = [block('/c', chained)]
    const full = own[0]?.sections.flatMap((s) => s.rows).find((e) => e.row.title === 'tail')
    expect(full?.joinedAbove).toBe(true)
    const stale = applyView('stale', own, { epic: null, sort: null })
    expect(stale.map((g) => g.rows.map((e) => [e.row.title, e.joinedAbove]))).toEqual([[['tail', false]]])
  })

  it('a chain kept whole keeps its join', () => {
    const chained = [row('/c', E1, 1, 'head'), row('/c', E1, 2, 'tail', { over: { blockedBy: link('o/r#1') } })]
    const all = applyView('everything', [block('/c', chained)], { epic: null, sort: null })
    expect(all.map((g) => g.rows.map((e) => [e.row.title, e.joinedAbove]))).toEqual([[['head', false], ['tail', true]]])
  })

  it('One epic scopes the epic by project: two projects that both have E1 do not mix', () => {
    const two = [block('/a', [row('/a', E1, 1, 'x')]), block('/b', [row('/b', E1, 2, 'y')])]
    const groups = applyView('one-epic', two, { epic: '/a\nepic:o/r#1', sort: null })
    expect(groups.flatMap(titlesOf)).toEqual(['x'])
    expect(epicChoices(two).map((c) => [c.key, c.label])).toEqual([
      ['/a\nepic:o/r#1', 'a · E1'],
      ['/b\nepic:o/r#1', 'b · E1'],
    ])
  })

  it('epicChoices uses the plain epic label when one project is shown', () => {
    expect(epicChoices(blocks.slice(0, 1)).map((c) => c.label)).toEqual(['E1', 'E2'])
  })

  it('Stale leaves out a snoozed story even when the server marked it stale', () => {
    const snoozedOld = [block('/a', [row('/a', E1, 1, 'zz', { annotations: { snoozed: { until: null }, stale: { since: '2026-09-01T00:00:00.000Z' } } }), row('/a', E1, 2, 'wk')])]
    expect(applyView('stale', snoozedOld, { epic: null, sort: null })).toEqual([])
  })
})

describe('Everything group order (VIEWS-1)', () => {
  it('lists epics in row order, not in the order their first row reaches a section', () => {
    const listed = [row('/d', E1, 1, 'late'), row('/d', E2, 2, 'asks', { state: needs('answer') })]
    const groups = applyView('everything', [block('/d', listed)], { epic: null, sort: null })
    expect(groups.map((g) => g.title)).toEqual(['d · E1', 'd · E2'])
  })

  it('titles a row with no epic "No epic"', () => {
    const none = makeRow({ n: 1, over: { project: '/d' } })
    expect(applyView('everything', [block('/d', [none])], { epic: null, sort: null }).map((g) => g.title)).toEqual(['d · No epic'])
  })
})
