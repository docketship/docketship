// docketship UX walk 2026-12-04: Home said "6 DO NOW" while Needs said "8 do now", and Rows said "106 BLOCKED ON YOU" while Needs said "95 need you".
// The extra rows are `fix` rows (red PRs and environments the hub already fixes). Home's panel and the Needs total leave them out; the Needs queue and the Rows list show them.
import { describe, expect, it } from 'vitest'
import { needsYouTotal, ownerQueue, type AttentionRow } from '../../src/core/attention.js'
import { dedupeNeeds } from '../../src/core/needs-dedupe.js'
import { reviewQueue } from '../../src/core/needs-matrix.js'
import type { PageRow } from '../../src/core/page-rows-types.js'
import type { Presentation } from '../../src/core/model.js'
import { needsView } from '../../src/page/v2/model.js'
import { needsStatus, withSubject } from '../../src/page/v2/needs-v2-model.js'
import { buttonLabel, rowsV2View, type ListedEntry } from '../../src/page/v2/rows-v2-model.js'
import { buildSections } from '../../src/page/rows-model.js'
import { makeRow, needs } from '../helpers/page-row.js'
import './../helpers/test-owner.js'

const NOW = Date.parse('2026-12-01T12:00:00.000Z')
const att = (n: number, need: string, label: string): AttentionRow => ({
  key: `story:acme/app#${n}`, kind: 'story', repo: 'acme/app', title: `Story ${n}`, url: null, updatedAt: '2026-12-01T08:00:00Z', threadUrl: null,
  presentation: { need, label, primary: 'answer', actions: [{ op: 'answer' }] },
} as unknown as AttentionRow)
const rows = [att(1, 'answer', 'HIGH: one'), att(2, 'answer', 'HIGH: two'), att(3, 'answer', 'plain'), att(4, 'fix', 'HIGH: red PR'), att(5, 'fix', 'HIGH: red env')]

describe('Home and Needs count the same do-now set', () => {
  it('both leave fix rows out of Do now, and the Needs line names the fixes', () => {
    const home = needsView(ownerQueue(rows), {}, NOW)
    const status = needsStatus(reviewQueue(dedupeNeeds(rows), {}), NOW)
    expect(home?.doNow).toBe(2)
    expect(status.doNow).toBe(home?.doNow)
    expect(status.fixes).toBe(2)
    expect(needsYouTotal(rows)).toBe(3)
  })
})

describe('Rows blocked count', () => {
  it('counts the fix rows inside blocked and reports how many they are, so blocked minus fixes is the Needs total', () => {
    const fix = (n: number): PageRow => { const r = makeRow({ n, state: needs('answer') }); return { ...r, presentation: { ...r.presentation, need: 'fix', primary: 'answer', actions: [{ op: 'answer' }] } as Presentation } }
    const ask = (n: number): PageRow => { const r = makeRow({ n, state: needs('answer') }); return { ...r, presentation: { ...r.presentation, need: 'answer', primary: 'answer', actions: [{ op: 'answer' }] } as Presentation } }
    const listed: ListedEntry[] = buildSections([ask(1), ask(2), fix(3)]).flatMap((s) => s.rows.map((entry) => ({ list: s.id, entry })))
    const view = rowsV2View(listed, { needsMe: true, filter: '', oldestFirst: true, includeRepo: () => true })
    expect(view.counts.blocked).toBe(3)
    expect(view.blockedFixes).toBe(1)
    expect(view.counts.blocked - view.blockedFixes).toBe(2)
  })
})

describe('Rows blocked count and repeated questions', () => {
  it('blocked minus fixes minus repeats equals the Needs total on one fixture', () => {
    const card = (n: number, need: string, question: string): PageRow => {
      const r = makeRow({ n, state: needs('answer') })
      return { ...r, presentation: { ...r.presentation, need, primary: 'answer', actions: [{ op: 'answer' }], decision: { question, why: '', options: [] } } as Presentation }
    }
    const pageRows = [card(1, 'answer', 'Is PR #9 ready to merge?'), card(2, 'answer', 'Is PR #9 ready to merge?'), card(3, 'answer', 'Start #3?'), card(4, 'fix', 'Is PR #4 red?')]
    const listed: ListedEntry[] = buildSections(pageRows).flatMap((s) => s.rows.map((entry) => ({ list: s.id, entry })))
    const view = rowsV2View(listed, { needsMe: true, filter: '', oldestFirst: true, includeRepo: () => true })
    const attention = pageRows.map((r) => ({ key: r.key, repo: r.repo, title: r.title, presentation: r.presentation, filedAt: r.filedAt ?? undefined })) as unknown as AttentionRow[]
    expect(view.counts.blocked).toBe(4)
    expect(view.blockedFixes).toBe(1)
    expect(view.blockedRepeats).toBe(1)
    expect(view.counts.blocked - view.blockedFixes - view.blockedRepeats).toBe(needsYouTotal(attention))
  })
})

describe('withSubject keeps one copy of the subject', () => {
  it('leaves a short question alone when it already names the title', () => {
    expect(withSubject('Story 7?', { title: 'Story 7', key: 'story:acme/app#7' })).toBe('Story 7?')
  })
})

describe('Rows short labels', () => {
  it('names an answer launch Answer and a thread open Open thread', () => {
    const r = {} as never
    expect(buttonLabel(r, 'answer')).toBe('Answer questions')
    expect(buttonLabel(r, 'open')).toBe('Open thread')
  })
})

describe('withSubject', () => {
  it('leads a bare question with the row title, else its number', () => {
    expect(withSubject('Start one?', { title: 'Hub restarts on deploy', key: 'story:acme/app#5882' })).toBe('Hub restarts on deploy: Start one?')
    expect(withSubject('Start one?', { title: '', key: 'story:acme/app#5882' })).toBe('#5882: Start one?')
    expect(withSubject('Is PR 1944 ready to merge?', { title: 'x', key: 'pr:acme/app#1944' })).toBe('Is PR 1944 ready to merge?')
  })
})
