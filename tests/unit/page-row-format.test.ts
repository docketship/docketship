// Story #315, stage 2b: the PageRow helpers at the end of src/page/row-format.ts. Each reads the server's presentation or a display
// field and decides no state of its own.
import { describe, expect, it } from 'vitest'
import { epicChipTitle, issueUrlOf, noteOf, prLinkOf, refLabel, rowTone, stateDetail, stateWord } from '../../src/page/row-format.js'
import { makeRow } from '../helpers/page-row.js'
import { busyCases, idleCases } from '../fixtures/row-states.js'

describe('rowTone', () => {
  it('maps every section and need the core presents to a status colour class the stylesheet has', () => {
    const known = new Set(['running', 'ready', 'blocked', 'needs-input', 'deferred', 'done', 'snoozed', 'stale', 'proposed', 'verify'])
    for (const c of idleCases()) expect(known.has(rowTone(makeRow({ kind: c.subject, state: { kind: 'idle', facts: c.facts, t3: 'ok' } })))).toBe(true)
    for (const c of busyCases()) expect(known.has(rowTone(makeRow({ state: { kind: 'busy', work: c.work, facts: { kind: 'ready' } } })))).toBe(true)
  })

  it('reads the section: ready is ready, a fix need is the warning colour, a verify need is verify', () => {
    expect(rowTone(makeRow())).toBe('ready')
    expect(rowTone(makeRow({ kind: 'pr', state: { kind: 'idle', facts: { kind: 'red', why: ['checks'] }, t3: 'ok' } }))).toBe('blocked')
    expect(rowTone(makeRow({ kind: 'epic', state: { kind: 'idle', facts: { kind: 'needs-owner', need: 'verify', detail: '' }, t3: 'ok' } }))).toBe('verify')
  })

  it('reads a tidy row as blocked', () => {
    expect(rowTone(makeRow({ state: { kind: 'idle', facts: { kind: 'held', why: { code: 'data', finding: { code: 'cycle', text: 'a -> b -> a' } } }, t3: 'ok' } }))).toBe('blocked')
  })
})

describe('rowStateTitle and shortLabel', () => {

  it('the state word is the need in Needs you, the section name for Ready, Draft, Held, Proposed, Epic and Snoozed, and the label head otherwise', () => {
    expect(stateWord({ section: 'needs-you', need: 'answer', label: 'Which backoff?' })).toBe('Input')
    expect(stateWord({ section: 'needs-you', need: 'stopped', label: 'Marked active, no thread' })).toBe('Stopped')
    expect(stateWord({ section: 'needs-you', need: 'fix', label: 'Red: checks failing' })).toBe('Fix')
    expect(stateWord({ section: 'needs-you', need: 'merge', label: 'Ready to merge' })).toBe('Merge')
    expect(stateWord({ section: 'ready', label: 'Ready' })).toBe('Ready')
    expect(stateWord({ section: 'held', label: 'Held: on-hold label' })).toBe('Held')
    expect(stateWord({ section: 'epics', label: '5 open stories' })).toBe('Epic')
    expect(stateWord({ section: 'tidy', label: 'No GOAL line' })).toBe('Tidy')
    expect(stateWord({ section: 'waiting', label: 'Blocked on #1, #2' })).toBe('Blocked')
    expect(stateWord({ section: 'waiting', label: 'In review: PR #7' })).toBe('In review')
    expect(stateWord({ section: 'running', label: 'Working' })).toBe('Working')
  })

  it('the state detail is what the label says beyond the word, and empty when the label is the word', () => {
    expect(stateDetail({ section: 'waiting', label: 'Blocked on #1, #2' })).toBe('on #1, #2')
    expect(stateDetail({ section: 'needs-you', need: 'answer', label: 'Which backoff?' })).toBe('Which backoff?')
    expect(stateDetail({ section: 'needs-you', need: 'fix', label: 'Red: checks failing' })).toBe('Red: checks failing')
    expect(stateDetail({ section: 'needs-you', need: 'approve', label: 'Approve?' })).toBe('')
    expect(stateDetail({ section: 'ready', label: 'Ready' })).toBe('')
    expect(stateDetail({ section: 'tidy', label: 'No GOAL line' })).toBe('No GOAL line')
  })

})

describe('refLabel, issueUrlOf and idLabel', () => {
  it('a ref in the row repo reads #N, in another repo reads in full', () => {
    expect(refLabel('o/r#12', 'o/r')).toBe('#12')
    expect(refLabel('O/R#12', 'o/r')).toBe('#12')
    expect(refLabel('x/y#9', 'o/r')).toBe('x/y#9')
  })

  it('builds the issue url the Open blocker route builds', () => {
    expect(issueUrlOf('acme/widgets#5')).toBe('https://github.com/acme/widgets/issues/5')
  })



  it("the chip's tooltip names the story's epic title, and an epic row's own title", () => {
    const epic = { key: 'epic:o/r#1132', title: 'EPIC: a reusable GitHub mirror component', url: '', ladderId: 'E1132' }
    expect(epicChipTitle(makeRow({ n: 1298, over: { epic, epicCode: 'MIRROR' } }))).toBe('EPIC: a reusable GitHub mirror component')
    expect(epicChipTitle(makeRow({ kind: 'epic', n: 1132, over: { title: 'EPIC: a reusable GitHub mirror component', epicCode: 'MIRROR' } }))).toBe('EPIC: a reusable GitHub mirror component')
    expect(epicChipTitle(makeRow({ n: 5, over: { epicCode: 'MIRROR' } }))).toBe('MIRROR')
  })
})

describe('prLinkOf', () => {
  it('a PR row links itself; a story in review links its first PR; any other row links nothing', () => {
    expect(prLinkOf(makeRow({ kind: 'pr', n: 7, over: { url: 'https://github.com/o/r/pull/7' } }))).toEqual({ number: 7, url: 'https://github.com/o/r/pull/7' })
    const inReview = makeRow({ state: { kind: 'idle', facts: { kind: 'in-review', prs: [{ repo: 'o/r', number: 9, url: 'https://github.com/o/r/pull/9' }] }, t3: 'ok' } })
    expect(prLinkOf(inReview)).toEqual({ number: 9, url: 'https://github.com/o/r/pull/9' })
    expect(prLinkOf(makeRow())).toBeNull()
    expect(prLinkOf(makeRow({ kind: 'pr', over: { url: '' } }))).toBeNull()
  })
})

describe('noteOf', () => {
  it('a snooze note shows only while the row sits in the snoozed section', () => {
    expect(noteOf(makeRow({ annotations: { snoozed: { until: null } } }))).toBe('until changed')
    const awake = makeRow({ state: { kind: 'idle', facts: { kind: 'needs-owner', need: 'approve', detail: '' }, t3: 'ok' }, annotations: { snoozed: { until: null } } })
    expect(awake.presentation.section).toBe('needs-you')
    expect(noteOf(awake)).toBe('')
  })

  it('then the thread note, then the open blocked_by links', () => {
    expect(noteOf(makeRow({ over: { threadNote: 'active 3m ago', blockedBy: [{ ref: 'o/r#2', state: 'open' }] } }))).toBe('active 3m ago')
    expect(noteOf(makeRow({ over: { blockedBy: [{ ref: 'o/r#2', state: 'open' }, { ref: 'o/r#3', state: 'unknown' }] } }))).toBe('blocked by #2, #3')
    expect(noteOf(makeRow({ over: { blockedBy: [{ ref: 'o/r#2', state: 'closed' }] } }))).toBe('')
  })

  // docketship#1608
  it('adds why the bridge pressed no Fix after the red label\'s detail', () => {
    const red = makeRow({ state: { kind: 'idle', facts: { kind: 'red', why: ['conflict'] }, t3: 'ok' }, over: { fixNote: 'bridge full 3 of 3' } })
    expect(noteOf(red)).toBe('Red: merge conflict · bridge full 3 of 3')
    expect(noteOf(makeRow({ over: { fixNote: null } }))).toBe('')
  })
})
