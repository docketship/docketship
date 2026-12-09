// docketship#3865: the hub hands the page row's Fix note to the touchpoint count, so a red PR row whose Fix never started does not count as `fix-exhausted`.
import { describe, expect, it } from 'vitest'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { touchpointRowOf } from '../../../packages/hub/src/touchpoints.js'
import { touchpointCounts } from '../../../src/core/touchpoints.js'

const redPr = (fixNote: string | null, label = 'Red: checks failing', number = 7): Partial<PageRow> => ({
  key: `pr:acme/app#${number}`, kind: 'pr', repo: 'acme/app', labels: [], closes: [], fixNote,
  presentation: { section: 'needs-you', need: 'fix', label } as PageRow['presentation'],
})
const classesOf = (row: Partial<PageRow>) => touchpointCounts([touchpointRowOf(row)!], new Set([row.key!]))['acme/app']!.classes

describe('touchpointRowOf', () => {
  it('carries the page row Fix note into the row the count reads', () => {
    expect(touchpointRowOf(redPr('3 Fix launches spent'))?.fixNote).toBe('3 Fix launches spent')
    expect(classesOf(redPr('3 Fix launches spent'))['fix-exhausted']).toBe(1)
    expect(classesOf(redPr('Fix thread failed: x'))['fix:other']).toBe(1)
    expect(classesOf(redPr(null))['fix:other']).toBe(1)
  })

  it('returns null for a row with no presentation or no labels', () => {
    expect(touchpointRowOf({ ...redPr(null), presentation: undefined })).toBeNull()
    expect(touchpointRowOf({ ...redPr(null), labels: undefined })).toBeNull()
  })
})

// docketship#4320: a spent Fix counts as `fix-exhausted` whatever words the red label opens with; the label prefix `Red: checks failing` left held and stale-status rows in `fix:other`.
describe('a spent Fix on any red label', () => {
  it.each([
    ['Red since the merge ask: checks failing; no Fix: 3 Fix launches spent', '3 Fix launches spent'],
    ['Red: status docketship/done-when pending since 2026-11-25T20:41:44Z', 'Fix settled with no push'],
    ['Red, Fix waits on Ada Lovelace: checks failing', 'Fix attempts: Fix settled with no push; Escalated Fix settled with no push'],
  ])('counts %j as fix-exhausted', (label, note) => {
    expect(classesOf(redPr(note, label))).toEqual({ 'brief-defect': 0, 'fix-exhausted': 1 })
  })

  it.each([
    ['Red since the merge ask: merge conflict; no Fix: Fix ended WAITING ON james: merge hold', 'Fix ended WAITING ON james: merge hold'],
    ['Red: checks failing, merge conflict', 'Fix ended WAITING ON checks: the repo preflight'],
    ['Red: status docketship/done-when pending since 2026-11-26T01:19:59Z', null],
  ])('keeps %j in fix:other', (label, note) => {
    expect(classesOf(redPr(note, label))).toEqual({ 'brief-defect': 0, 'fix:other': 1 })
  })

  // The 24 rows with need `fix` in one repo on the live hub, 2026-11-27 (docketship#4320) (labels cut after the class-bearing words).
  const LIVE: Array<[number, string, string | null]> = [
    [1156, 'Red since the merge ask: checks failing; no Fix: 3 Fix launches spent', '3 Fix launches spent'],
    [1625, 'Red since the merge ask: checks failing, merge conflict; no Fix: 3 Fix launches spent', '3 Fix launches spent'],
    [1852, 'Red: checks failing', '3 Fix launches spent'],
    [1939, 'Red: checks failing', 'Fix settled with no push'],
    [2005, 'Red since the merge ask: checks failing, merge conflict; no Fix: 3 Fix launches spent', '3 Fix launches spent'],
    [2123, 'Red since the merge ask: checks failing, merge conflict; no Fix: 3 Fix launches spent', '3 Fix launches spent'],
    [2217, 'Red: checks failing, merge conflict', '3 Fix launches spent'],
    [2306, 'Red: checks failing, merge conflict', '3 Fix launches spent'],
    [2353, 'Red: checks failing', '3 Fix launches spent'],
    [2387, 'Red since the merge ask: checks failing, merge conflict; no Fix: 3 Fix launches spent', '3 Fix launches spent'],
    [2406, 'Red since the merge ask: checks failing; no Fix: 3 Fix launches spent', '3 Fix launches spent'],
    [2518, 'Red since the merge ask: checks failing; no Fix: Fix ended WAITING ON james: merge hold touches infra/**', 'Fix ended WAITING ON james: merge hold touches infra/**'],
    [2624, 'Red: checks failing, merge conflict', 'Fix ended WAITING ON checks: the repo preflight on `001ec3793` (t3_background_wait, task byztvolv9)'],
    [2631, 'Red: checks failing, merge conflict', 'story #2621 reads ready'],
    [2658, 'Red: status docketship/done-when pending since 2026-11-25T20:41:44Z', '3 Fix launches spent'],
    [2701, 'Red since the merge ask: merge conflict; no Fix: Fix ended WAITING ON james: merge hold on `infra/**`', 'Fix ended WAITING ON james: merge hold on `infra/**`'],
    [2717, 'Red since the merge ask: status docketship/done-when pending since 2026-11-26T01:19:59Z, merge conflict; no Fix: Fix ended WAITING ON james: merge hold on infra/**', 'Fix ended WAITING ON james: merge hold on infra/**'],
    [2736, 'Red: status docketship/done-when pending since 2026-11-26T12:10:56Z, merge conflict', 'Fix settled with no push'],
    [2762, 'Red: status docketship/done-when pending since 2026-11-26T13:17:12Z, merge conflict', 'Fix settled with no push'],
    [2777, 'Red since the merge ask: status docketship/done-when pending since 2026-11-26T08:11:04Z, merge conflict; no Fix: Fix ended WAITING ON james: merge hold on `infra/platform/index.ts`', 'Fix ended WAITING ON james: merge hold on `infra/platform/index.ts`'],
    [2799, 'Red: status docketship/done-when pending since 2026-11-26T08:55:59Z', 'Fix attempts: Fix settled with no push; Fix relaunched, no push; Escalated Fix settled with no push'],
    [2807, 'Red: status docketship/done-when pending since 2026-11-26T14:14:35Z, merge conflict', 'Fix settled with no push'],
    [2863, 'Run interrupted', null],
    [2611, 'Run interrupted', null],
  ]

  it('leaves only the waits other stories own in fix:other on the 2026-11-27 live rows of one repo', () => {
    const rows = LIVE.map(([n, label, note]) => touchpointRowOf(redPr(note, label, n))!)
    const classes = touchpointCounts(rows, new Set(rows.map((r) => r.key)))['acme/app']!.classes
    expect(classes).toEqual({ 'brief-defect': 0, 'fix-exhausted': 16, 'fix:other': 8 })
  })
})
