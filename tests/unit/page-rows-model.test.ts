// The page's row model (story #315, reqts/picker-page-rows.md): sections, subsections, counts, projects, epic groups, chains,
// views and keyboard actions, all read from a PageRow's `presentation` and fields.
import { describe, expect, it } from 'vitest'
import { forViewer } from '../../src/core/addressee.js'
import { SECTIONS, type RowState, type Wait } from '../../src/core/model.js'
import {
  applyView,
  buildSections,
  byEpicGroups,
  computeChains,
  epicChoices,
  epicGroups,
  filterEntries,
  formatAgeBucket,
  keyAction,
  nextSelection,
  projectSummaries,
  rowMatchesFilter,
  sectionIdOf,
  type SectionId,
  sortEntries,
  visibleRows } from '../../src/page/rows-model.js'









































import { busyCases, idleCases } from '../fixtures/row-states.js'
import { makeRow, ready } from '../helpers/page-row.js'

const idRows = (sections: ReturnType<typeof buildSections>, id: string) => sections.find((s) => s.id === id)?.rows.map((e) => e.row.key) ?? []

describe('buildSections over every RowState fixture at once (moved from page-app-rows, #2251)', () => {
  const rows = [
    ...idleCases().map((c) => ({ kind: c.subject, state: { kind: 'idle' as const, facts: c.facts, t3: 'ok' as const } })),
    ...busyCases().map((c) => ({ kind: 'story' as const, state: { kind: 'busy' as const, work: c.work, facts: { kind: 'ready' as const } } })),
  ].map((c, i) => makeRow({ n: i + 1, kind: c.kind, state: c.state }))
  const sections = buildSections(rows)

  it('places each row in the list sectionIdOf names, once, and in no other list', () => {
    for (const row of rows) {
      const holders = sections.filter((s) => s.rows.some((e) => e.row.key === row.key))
      expect(holders.map((s) => s.id), row.key).toEqual([sectionIdOf(row)])
    }
  })

})

describe('buildSections: every RowState fixture lands where its presentation says', () => {
  const cases = [
    ...idleCases().map((c) => ({ name: c.name, row: makeRow({ kind: c.subject, state: { kind: 'idle', facts: c.facts, t3: 'ok' } }) })),
    ...busyCases().map((c) => ({ name: c.name, row: makeRow({ state: { kind: 'busy', work: c.work, facts: { kind: 'ready' } } }) })),
  ]

  it.each(cases)('$name', ({ row }) => {
    const sections = buildSections([row])
    const holding = sections.filter((s) => s.rows.length > 0)
    expect(holding).toHaveLength(1)
    const [only] = holding
    expect(only?.id).toBe(sectionIdOf(row))
    expect(only?.rows.map((e) => e.row.key)).toEqual([row.key])
  })


  it('collapses Waiting and Done by default, and no other list', () => {
    expect(buildSections([]).filter((s) => s.collapsedByDefault).map((s) => s.id)).toEqual(['nothing:waiting', 'done'])
  })
})


const idle = (facts: Extract<RowState, { kind: 'idle' }>['facts']): RowState => ({ kind: 'idle', facts, t3: 'ok' })
const needsJames = (need: 'answer' | 'approve' | 'review' | 'verify' | 'stopped' | 'done-claimed' | 'activate' | 'define', detail = 'd'): RowState => idle({ kind: 'needs-owner', need, detail })
const endedWaitingOn = (wait: Wait): RowState => ({
  kind: 'busy',
  work: { kind: 'ended', thread: { threadId: 't' }, ending: { kind: 'waiting-on', pr: null, text: 'a reply', wait }, draining: false },
  facts: { kind: 'ready' },
})

describe('lists: which list each row lands in, by who acts next', () => {
  const place = (row: ReturnType<typeof makeRow>) => sectionIdOf(row)

  it('puts every decision James owes in Blocked on you', () => {
    const rows = [
      makeRow({ n: 1, state: needsJames('answer') }),
      makeRow({ n: 2, state: needsJames('approve') }),
      makeRow({ n: 3, state: needsJames('verify') }),
      makeRow({ n: 4, kind: 'pr', state: idle({ kind: 'needs-review', holds: ['h'] }) }),
      makeRow({ n: 5, kind: 'pr', state: idle({ kind: 'mergeable' }) }),
      makeRow({ n: 6, state: idle({ kind: 'closed', how: 'done', reviewItems: [{ text: 'x', referencePath: null }] }) }),
      makeRow({ n: 7, state: needsJames('activate') }),
    ]
    expect(rows.map((r) => [r.presentation.section, r.presentation.need ?? null])).toEqual([
      ['needs-you', 'answer'], ['needs-you', 'approve'], ['needs-you', 'verify'], ['needs-you', 'review'], ['needs-you', 'merge'], ['needs-you', 'accept'], ['proposed', null],
    ])
    expect(rows.map(place)).toEqual(Array(7).fill('you:blocked'))
  })

  it('puts a Done, not yet seen notice in FYI, and keeps it out of the needs-you count', () => {
    const unseen: RowState = {
      kind: 'busy',
      work: { kind: 'ended', thread: { threadId: 't' }, ending: { kind: 'claims-done' }, draining: false, unseen: true },
      facts: { kind: 'closed', how: 'done', reviewItems: [] },
    }
    const notice = makeRow({ n: 1, state: unseen })
    const decision = makeRow({ n: 2, state: needsJames('answer') })
    expect(notice.presentation).toMatchObject({ section: 'needs-you', label: 'Done, not yet seen', primary: 'open' })
    expect(place(notice)).toBe('you:fyi')
    const sections = buildSections([notice, decision])
    expect(idRows(sections, 'you:fyi')).toEqual([notice.key])
    expect(idRows(sections, 'you:blocked')).toEqual([decision.key])
  })

  it('puts a ready row in Ready to start', () => {
    expect(place(makeRow())).toBe('you:ready')
  })

  it('puts fix and stopped needs, tidy rows and draft rows in Send back to Claude', () => {
    const red = makeRow({ n: 1, kind: 'pr', state: idle({ kind: 'red', why: ['checks'] }) })
    const stopped = makeRow({ n: 2, state: needsJames('stopped') })
    const data = makeRow({ n: 3, state: idle({ kind: 'held', why: { code: 'data', finding: { code: 'cycle', text: 'a -> b -> a' } } }) })
    const draft = makeRow({ n: 4, state: needsJames('define') })
    expect([red, stopped, data, draft].map((r) => r.presentation.section)).toEqual(['needs-you', 'needs-you', 'tidy', 'draft'])
    expect([red, stopped, data, draft].map(place)).toEqual(Array(4).fill('you:send-back'))
  })

  it('puts held: external, a forViewer-moved row and a thread waiting on a person in Someone else', () => {
    const external = makeRow({ n: 1, state: idle({ kind: 'held', why: { code: 'external', text: 'review from dana' } }) })
    const answer = makeRow({ n: 2, state: needsJames('answer') })
    const moved = { ...answer, ...forViewer(answer, { logins: ['dana'], maintainers: false }, { login: 'example-owner', role: 'maintainer' }) }
    const mergeable = makeRow({ n: 3, kind: 'pr', state: idle({ kind: 'mergeable' }) })
    const movedPr = { ...mergeable, ...forViewer(mergeable, { logins: ['dana'], maintainers: false }, { login: 'example-owner', role: 'maintainer' }) }
    const person = makeRow({ n: 4, state: endedWaitingOn({ kind: 'person', login: 'dana' }) })
    expect([external, moved, movedPr, person].map((r) => r.presentation.section)).toEqual(['waiting', 'waiting', 'waiting', 'waiting'])
    expect([external, moved, movedPr, person].map(place)).toEqual(Array(4).fill('someone-else'))
  })

  it('leaves a row addressed to the viewer in its own list', () => {
    const answer = makeRow({ n: 2, state: needsJames('answer') })
    const kept = { ...answer, ...forViewer(answer, { logins: [], maintainers: true }, { login: 'example-owner', role: 'maintainer' }) }
    expect(place(kept)).toBe('you:blocked')
  })

  it('leaves other waiting rows in Waiting, and thread endings that wait on checks, merge, James or a date out of Someone else', () => {
    const rows = [
      makeRow({ n: 1, state: idle({ kind: 'blocked', refs: ['o/r#9'] }) }),
      makeRow({ n: 2, state: idle({ kind: 'deferred', until: 'x' }) }),
      makeRow({ n: 3, kind: 'pr', state: idle({ kind: 'checking' }) }),
      makeRow({ n: 4, kind: 'pr', state: idle({ kind: 'draft' }) }),
      makeRow({ n: 5, state: idle({ kind: 'held', why: { code: 'on-hold-label' } }) }),
      makeRow({ n: 6, annotations: { snoozed: { until: null } } }),
      makeRow({ n: 7, state: endedWaitingOn({ kind: 'checks', pr: null }) }),
      makeRow({ n: 8, state: endedWaitingOn({ kind: 'until', date: '2026-11-01' }) }),
      // docketship#4773: a PR held only by an open blocker waits on that issue, not on a person.
      makeRow({ n: 9, kind: 'pr', state: idle({ kind: 'needs-review', holds: ['blocked by o/r#9'] }) }),
    ]
    expect(rows.map(place)).toEqual(Array(9).fill('nothing:waiting'))
  })

  // docketship#426: a draft PR row names its author and the days since the last push; one a reviewer opened moves to Needs you after 7 days.
  it('names a draft PR author and age, and moves a draft idle over 7 days from a reviewer to Needs you', () => {
    const fresh = makeRow({ n: 1, kind: 'pr', state: idle({ kind: 'draft', by: 'reviewer-a', days: 3 }) })
    const stale = makeRow({ n: 2, kind: 'pr', state: idle({ kind: 'draft', by: 'reviewer-a', days: 30, stale: true }) })
    const owned = makeRow({ n: 3, kind: 'pr', state: idle({ kind: 'draft', by: 'the-owner', days: 30 }) })
    expect([fresh, stale, owned].map((r) => r.presentation.label)).toEqual(['Draft PR by reviewer-a, 3 days', 'Draft PR by reviewer-a, 30 days', 'Draft PR by the-owner, 30 days'])
    expect([fresh, stale, owned].map((r) => r.presentation.section)).toEqual(['waiting', 'needs-you', 'waiting'])
    expect(stale.presentation.primary).toBe('open-pr')
  })

  it('puts a working thread in Claude working and an epic in Epics', () => {
    const working = makeRow({ n: 1, state: { kind: 'busy', work: { kind: 'working', thread: { threadId: 't' }, lastActivityAt: 't' }, facts: { kind: 'ready' } } })
    expect(place(working)).toBe('nothing:working')
    expect(place(makeRow({ n: 2, kind: 'epic' }))).toBe('nothing:epics')
  })

  it('puts a closed row in done', () => {
    expect(place(makeRow({ state: idle({ kind: 'closed', how: 'done', reviewItems: [] }) }))).toBe('done')
  })

  it('lists the rows of a mixed set in list order, one list each', () => {
    const rows = [
      makeRow({ n: 1, kind: 'epic' }),
      makeRow({ n: 2, kind: 'pr', state: idle({ kind: 'red', why: ['checks'] }) }),
      makeRow({ n: 3 }),
      makeRow({ n: 4, state: needsJames('answer') }),
      makeRow({ n: 5, state: idle({ kind: 'blocked', refs: [] }) }),
    ]
    const sections = buildSections(rows)
    expect(sections.filter((s) => s.rows.length > 0).map((s) => [s.id, s.rows.map((e) => e.row.key)])).toEqual([
      ['you:blocked', ['story:o/r#4']],
      ['you:ready', ['story:o/r#3']],
      ['you:send-back', ['pr:o/r#2']],
      ['nothing:waiting', ['story:o/r#5']],
      ['nothing:epics', ['epic:o/r#1']],
    ])
  })

  it('sorts a row whose label contains HIGH: ahead of older rows in Blocked on you', () => {
    const older = makeRow({ n: 1, state: needsJames('answer', 'which backoff?'), over: { filedAt: '2026-10-01T00:00:00.000Z' } })
    const high = makeRow({ n: 2, state: needsJames('answer', 'HIGH: prod infra, apply?'), over: { filedAt: '2026-10-05T00:00:00.000Z' } })
    const merge = makeRow({ n: 3, kind: 'pr', state: idle({ kind: 'mergeable' }), over: { filedAt: '2026-10-02T00:00:00.000Z' } })
    const high2 = makeRow({ n: 4, state: needsJames('answer', 'HIGH: data loss?'), over: { filedAt: '2026-10-06T00:00:00.000Z' } })
    expect(high.presentation.label).toContain('HIGH:')
    expect(idRows(buildSections([older, merge, high2, high]), 'you:blocked')).toEqual([high.key, high2.key, older.key, merge.key])
  })

  it('does not reorder lists other than Blocked on you for a HIGH: label', () => {
    const plain = makeRow({ n: 1, state: needsJames('stopped'), over: { filedAt: '2026-10-01T00:00:00.000Z' } })
    const high = makeRow({ n: 2, kind: 'pr', state: idle({ kind: 'red', why: ['checks'] }), over: { filedAt: '2026-10-05T00:00:00.000Z' } })
    expect(idRows(buildSections([high, plain]), 'you:send-back')).toEqual([plain.key, high.key])
  })

  it('keeps tidy last before done in the core section order', () => {
    expect(SECTIONS.indexOf('tidy')).toBe(SECTIONS.indexOf('done') - 1)
  })
})

describe('buildSections: order, chains, the New flag', () => {
  it('orders a section by filedAt, oldest first', () => {
    const rows = [
      makeRow({ n: 3, over: { filedAt: '2026-10-03T00:00:00.000Z' } }),
      makeRow({ n: 1, over: { filedAt: '2026-10-01T00:00:00.000Z' } }),
      makeRow({ n: 2, over: { filedAt: '2026-10-02T00:00:00.000Z' } }),
    ]
    expect(idRows(buildSections(rows), 'you:ready')).toEqual(['story:o/r#1', 'story:o/r#2', 'story:o/r#3'])
  })

  it('keeps a chain together in chain order and joins each later member to the one above', () => {
    const epic = { key: 'epic:o/r#9', title: 'E', url: 'u' }
    const a = makeRow({ n: 1, over: { epic, filedAt: '2026-10-05T00:00:00.000Z' } })
    const b = makeRow({ n: 2, over: { epic, filedAt: '2026-10-06T00:00:00.000Z', blockedBy: [{ ref: 'o/r#1', state: 'open' }] } })
    const c = makeRow({ n: 3, over: { epic, filedAt: '2026-10-02T00:00:00.000Z' } })
    const ready = buildSections([b, c, a]).find((s) => s.id === 'you:ready')
    expect(ready?.rows.map((e) => e.row.key)).toEqual(['story:o/r#3', 'story:o/r#1', 'story:o/r#2'])
    expect(ready?.rows.map((e) => e.joinedAbove)).toEqual([false, false, true])
    expect(computeChains([a, b, c]).get('story:o/r#2')).toEqual({ id: 'story:o/r#1', index: 2, length: 2 })
  })

  it('marks an annotations.new row fresh until its key is in the clicked set', () => {
    const row = makeRow({ annotations: { new: true } })
    expect(buildSections([row]).find((s) => s.id === 'you:ready')?.rows[0]?.fresh).toBe(true)
    expect(buildSections([row], { clicked: new Set([row.key]) }).find((s) => s.id === 'you:ready')?.rows[0]?.fresh).toBe(false)
    expect(buildSections([makeRow()]).find((s) => s.id === 'you:ready')?.rows[0]?.fresh).toBe(false)
  })
})

describe('projectSummaries', () => {
  it('derives label and ready count from the rows by project', () => {
    const rows = [
      makeRow({ n: 1, over: { project: '/work/alpha' } }),
      makeRow({ n: 2, over: { project: '/work/alpha' } }),
      makeRow({ n: 3, over: { project: '/work/alpha' }, annotations: { snoozed: { until: null } } }),
      makeRow({ n: 4, over: { project: '/work/beta' }, state: { kind: 'idle', facts: { kind: 'blocked', refs: [] }, t3: 'ok' } }),
    ]
    expect(projectSummaries(rows)).toEqual([
      { project: '/work/alpha', label: 'alpha', ready: 2, total: 3 },
      { project: '/work/beta', label: 'beta', ready: 0, total: 1 },
    ])
  })

  it('orders projects by the oldest ready row, then by path', () => {
    const rows = [
      makeRow({ n: 1, over: { project: '/b', filedAt: '2026-10-05T00:00:00.000Z' } }),
      makeRow({ n: 2, over: { project: '/a', filedAt: '2026-10-06T00:00:00.000Z' } }),
      makeRow({ n: 3, over: { project: '/c' }, state: { kind: 'idle', facts: { kind: 'deferred', until: 'x' }, t3: 'ok' } }),
    ]
    expect(projectSummaries(rows).map((p) => p.project)).toEqual(['/b', '/a', '/c'])
  })

  it('does not count a done row in total', () => {
    const rows = [makeRow({ n: 1 }), makeRow({ n: 2, state: { kind: 'idle', facts: { kind: 'closed', how: 'done', reviewItems: [] }, t3: 'ok' } })]
    expect(projectSummaries(rows)[0]).toMatchObject({ ready: 1, total: 1 })
  })
})

describe('epic groups', () => {
  const epicRef = { key: 'epic:o/r#9', title: 'EPIC: The nine', url: 'https://github.com/o/r/issues/9' }
  const epicRow = makeRow({ n: 9, kind: 'epic', over: { title: 'EPIC: The nine' } })
  const rows = [
    epicRow,
    makeRow({ n: 1, over: { epic: epicRef } }),
    makeRow({ n: 2, over: { epic: epicRef }, state: { kind: 'idle', facts: { kind: 'closed', how: 'done', reviewItems: [] }, t3: 'ok' } }),
    makeRow({ n: 3 }),
    makeRow({ n: 4, over: { epic: epicRef }, annotations: { snoozed: { until: null } } }),
  ]
  const sections = buildSections(rows)

  it('carries the epic handle from the epic row, or from the ref a story holds when the epic row is not listed (#440)', () => {
    const withHandle = [makeRow({ n: 9, kind: 'epic', over: { ladderId: 'E9' } }), makeRow({ n: 1, over: { epic: epicRef } })]
    expect(epicGroups(withHandle, buildSections(withHandle)).find((g) => g.epic === 'epic:o/r#9')?.handle).toBe('E9')
    const refOnly = [makeRow({ n: 1, over: { epic: { ...epicRef, ladderId: 'E9' } } })]
    expect(epicGroups(refOnly, buildSections(refOnly)).find((g) => g.epic === 'epic:o/r#9')?.handle).toBe('E9')
    const none = [makeRow({ n: 1, over: { epic: epicRef } })]
    expect(epicGroups(none, buildSections(none)).find((g) => g.epic === 'epic:o/r#9')?.handle).toBeNull()
  })

  it("heads an epic group with the epic's short code in place of its E<number> ladder id", () => {
    const withCode = [makeRow({ n: 9, kind: 'epic', over: { ladderId: 'E9', epicCode: 'MIRROR' } }), makeRow({ n: 1, over: { epic: epicRef } })]
    expect(epicGroups(withCode, buildSections(withCode)).find((g) => g.epic === 'epic:o/r#9')?.handle).toBe('MIRROR')
    const refOnly = [makeRow({ n: 1, over: { epic: { ...epicRef, ladderId: 'E9' }, epicCode: 'MIRROR' } })]
    expect(epicGroups(refOnly, buildSections(refOnly)).find((g) => g.epic === 'epic:o/r#9')?.handle).toBe('MIRROR')
  })

  it('groups stories under their epic, leaves the epic row as the header, and drops done and snoozed rows', () => {
    const groups = epicGroups(rows, sections)
    const nine = groups.find((g) => g.epic === 'epic:o/r#9')
    expect(nine).toMatchObject({ label: '#9', title: 'The nine', issue: 9, url: 'https://github.com/o/r/issues/9', done: 1, finished: false })
    expect(nine?.rows.map((e) => e.row.key)).toEqual(['story:o/r#1'])
    expect(groups.find((g) => g.epic === '')?.rows.map((e) => e.row.key)).toEqual(['story:o/r#3'])
  })

  it('by-epic keeps snoozed rows and sinks a finished epic below one with open rows', () => {
    const allDone = makeRow({ n: 20, over: { epic: { key: 'epic:o/r#8', title: 'Eight', url: 'u' } }, state: { kind: 'idle', facts: { kind: 'closed', how: 'done', reviewItems: [] }, t3: 'ok' } })
    const all = [allDone, ...rows]
    const groups = byEpicGroups(all, buildSections(all))
    expect(groups.map((g) => g.epic)).toEqual(['epic:o/r#9', '', 'epic:o/r#8'])
    expect(groups.at(-1)).toMatchObject({ finished: true, done: 1 })
    expect(groups[0]?.rows.map((e) => e.row.key)).toEqual(['story:o/r#1', 'story:o/r#4'])
  })
})

describe('views', () => {
  const epicRef = { key: 'epic:o/r#9', title: 'Nine', url: 'u' }
  const rows = [
    makeRow({ n: 1, over: { epic: epicRef } }),
    makeRow({ n: 2, over: { epic: epicRef }, state: { kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail: 'd' }, t3: 'ok' } }),
    makeRow({ n: 3, kind: 'pr', state: { kind: 'idle', facts: { kind: 'red', why: ['checks'] }, t3: 'ok' } }),
    makeRow({ n: 4, over: { epic: epicRef }, annotations: { stale: { since: 'x' } } }),
  ]
  const block = { project: '/p', rows, sections: buildSections(rows) }

  it('needs-me is exactly the Blocked on you rows, in one group', () => {
    const groups = applyView('needs-me', [block], { epic: null, sort: null })
    expect(groups.map((g) => [g.key, g.title, g.rows.map((e) => e.row.key)])).toEqual([['you:blocked', 'Blocked on you', ['story:o/r#2']]])
    expect(groups.flatMap((g) => g.rows.map((e) => e.row.key))).toEqual(idRows(block.sections, 'you:blocked'))
  })

  it('needs-me puts a HIGH: row first and leaves out fix rows', () => {
    const urgent = makeRow({ n: 8, state: { kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail: 'HIGH: prod infra' }, t3: 'ok' } })
    const all = [...rows, urgent]
    const groups = applyView('needs-me', [{ project: '/p', rows: all, sections: buildSections(all) }], { epic: null, sort: null })
    expect(groups.map((g) => [g.key, g.rows.map((e) => e.row.key)])).toEqual([['you:blocked', ['story:o/r#8', 'story:o/r#2']]])
  })

  it('fires lists the Send back to Claude rows; prs lists pr rows; stale lists stale rows', () => {
    expect(applyView('fires', [block], { epic: null, sort: null }).flatMap((g) => g.rows.map((e) => e.row.key))).toEqual(['pr:o/r#3'])
    const stopped = makeRow({ n: 5, state: { kind: 'idle', facts: { kind: 'needs-owner', need: 'stopped', detail: 'd' }, t3: 'ok' } })
    const draft = makeRow({ n: 6, state: { kind: 'idle', facts: { kind: 'needs-owner', need: 'define', detail: 'd' }, t3: 'ok' } })
    const more = [...rows, stopped, draft]
    expect(applyView('fires', [{ project: '/p', rows: more, sections: buildSections(more) }], { epic: null, sort: null }).flatMap((g) => g.rows.map((e) => e.row.key)).sort()).toEqual(['pr:o/r#3', 'story:o/r#5', 'story:o/r#6'])
    expect(applyView('prs', [block], { epic: null, sort: null }).flatMap((g) => g.rows.map((e) => e.row.key))).toEqual(['pr:o/r#3'])
    expect(applyView('stale', [block], { epic: null, sort: null }).flatMap((g) => g.rows.map((e) => e.row.key))).toEqual(['story:o/r#4'])
  })

  it('one-epic shows only the chosen scoped epic and choices list each epic once', () => {
    const choices = epicChoices([block])
    expect(choices).toContainEqual({ key: '/p\nepic:o/r#9', label: 'Nine' })
    const groups = applyView('one-epic', [block], { epic: '/p\nepic:o/r#9', sort: null })
    expect(groups.flatMap((g) => g.rows.map((e) => e.row.key)).sort()).toEqual(['story:o/r#1', 'story:o/r#2', 'story:o/r#4'])
  })
})

describe('selection and keyboard', () => {
  const startable = makeRow({ n: 1 })
  const working = makeRow({ n: 2, state: { kind: 'busy', work: { kind: 'working', thread: { threadId: 't' }, lastActivityAt: 't' }, facts: ready.facts } })
  const snoozed = makeRow({ n: 3, annotations: { snoozed: { until: null } } })
  const confirmed = makeRow({ n: 4, state: { kind: 'idle', facts: { kind: 'needs-owner', need: 'stopped', detail: 'd' }, t3: 'ok' } })
  const rows = [startable, working, snoozed, confirmed]

  it('Enter acts on the start action the row offers, and on nothing else', () => {
    expect(keyAction('Enter', rows, startable.key)).toEqual({ type: 'act', key: startable.key, op: 'start' })
    expect(keyAction('Enter', rows, working.key)).toBeNull()
    // The core keeps Start on a snoozed ready row, so the key follows it.
    expect(keyAction('Enter', rows, snoozed.key)).toEqual({ type: 'act', key: snoozed.key, op: 'start' })
  })

  it('Enter skips a start action that needs confirmation or is disabled', () => {
    expect(confirmed.presentation.actions.find((a) => a.op === 'start')?.confirm).toBeDefined()
    expect(keyAction('Enter', rows, confirmed.key)).toBeNull()
    const disabled = { ...startable, presentation: { ...startable.presentation, actions: [{ op: 'start' as const, disabled: 'busy' }] } }
    expect(keyAction('Enter', [disabled], disabled.key)).toBeNull()
  })

  it('S opens the snooze menu on a row that offers snooze, unsnoozes a row that offers unsnooze, and ignores others', () => {
    expect(keyAction('s', rows, startable.key)).toEqual({ type: 'snooze-menu', key: startable.key })
    expect(keyAction('S', rows, snoozed.key)).toEqual({ type: 'act', key: snoozed.key, op: 'unsnooze' })
    expect(keyAction('s', rows, working.key)).toBeNull()
  })

  it('arrows move and clamp, R refreshes, other keys do nothing', () => {
    expect(keyAction('ArrowDown', rows, startable.key)).toEqual({ type: 'select', key: working.key })
    expect(keyAction('ArrowUp', rows, startable.key)).toEqual({ type: 'select', key: startable.key })
    expect(keyAction('r', rows, null)).toEqual({ type: 'refresh' })
    expect(keyAction('x', rows, startable.key)).toBeNull()
    expect(nextSelection(rows, null, 1)).toBe(startable.key)
    expect(nextSelection([], null, 1)).toBeNull()
  })

  it('visibleRows leaves out done rows and collapsed sections', () => {
    const done = makeRow({ n: 5, state: { kind: 'idle', facts: { kind: 'closed', how: 'done', reviewItems: [] }, t3: 'ok' } })
    const sections = buildSections([done, working, startable])
    expect(visibleRows(sections, new Set()).map((r) => r.key)).toEqual([startable.key, working.key])
    expect(visibleRows(sections, new Set<SectionId>(['nothing:working'])).map((r) => r.key)).toEqual([startable.key])
  })
})

describe('sort, filter, ages', () => {
  const a = makeRow({ n: 10, over: { title: 'Alpha picker', filedAt: '2026-10-01T00:00:00.000Z' } })
  const b = makeRow({ n: 9, over: { title: 'Beta', filedAt: '2026-10-03T00:00:00.000Z' } })
  const entries = buildSections([a, b]).find((s) => s.id === 'you:ready')?.rows ?? []

  it('sorts ids numerically and ages youngest first when ascending', () => {
    expect(sortEntries(entries, { key: 'id', dir: 'asc' }).map((e) => e.row.number)).toEqual([9, 10])
    expect(sortEntries(entries, { key: 'age', dir: 'asc' }).map((e) => e.row.number)).toEqual([9, 10])
    expect(sortEntries(entries, { key: 'age', dir: 'desc' }).map((e) => e.row.number)).toEqual([10, 9])
    expect(sortEntries(entries, null)).toBe(entries)
  })

  it('filters by a fuzzy match on title or reference', () => {
    expect(filterEntries(entries, 'pkr').map((e) => e.row.number)).toEqual([10])
    expect(filterEntries(entries, '#9').map((e) => e.row.number)).toEqual([9])
    expect(filterEntries(entries, '  ')).toBe(entries)
  })

  // #403 / #414: a PR row's number matches whole, with or without a leading `#`.
  describe('a PR row number', () => {
    const pr = makeRow({ n: 397, kind: 'pr', over: { title: 'A PR with no digits in its title' } })
    const story = makeRow({ n: 355, over: { title: 'A story with no digits in its title' } })

    it('matches the bare number and the number with a leading #', () => {
      expect(rowMatchesFilter(pr, '397')).toBe(true)
      expect(rowMatchesFilter(pr, '#397')).toBe(true)
    })

    it('does not match a different PR number', () => {
      expect(rowMatchesFilter(pr, '#398')).toBe(false)
    })

    it('does not match a row that is not a PR by a number it does not display', () => {
      expect(rowMatchesFilter(story, '397')).toBe(false)
    })

    it('still matches the issue reference of a story', () => {
      expect(rowMatchesFilter(story, '#355')).toBe(true)
    })

    it('filterEntries keeps only the entry whose PR number matches', () => {
      const other = makeRow({ n: 12, kind: 'pr', over: { title: 'Other change' } })
      const prEntries = buildSections([pr, other]).flatMap((s) => s.rows)
      expect(filterEntries(prEntries, '#397').map((e) => e.row.number)).toEqual([397])
    })
  })

  it('buckets ages', () => {
    const now = '2026-10-09T12:00:00.000Z'
    expect(formatAgeBucket('2026-10-09T11:58:00.000Z', now)).toBe('<5m')
    expect(formatAgeBucket('2026-10-09T10:00:00.000Z', now)).toBe('2h')
    expect(formatAgeBucket('2026-10-01T12:00:00.000Z', now)).toBe('1w')
  })
})
