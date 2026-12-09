// docketship#2760: the design loop's pure half: the panel score, the keep rule, the stop rule and the change brief.
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { PERSONAS } from '../../../src/core/design-judge.ts'
import { changePrompt, FRAME_TARGET, keepVerdict, LOOP_TARGETS, meetsBar, panelOf, PICKER_TARGET, type Panel } from '../../../src/core/design-loop.ts'

const IDS = PERSONAS.map((p) => p.id)
const report = (screenshot: string, scores: number[]) => ({
  screenshot,
  mean: 0,
  personas: PERSONAS.map((p, i) => ({ id: p.id, name: p.name, score: scores[i] ?? 0, findings: [{ region: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 }, note: `${p.id} sees ${screenshot}` }] })),
})
const panel = (scores: number[]): Panel => panelOf([report('a.png', scores)])

describe('panelOf', () => {
  it('averages each persona over the shots, then the personas, to two decimals', () => {
    const p = panelOf([report('live.png', [8, 6, 7, 5, 9]), report('stale.png', [7, 6, 6, 6, 8])])
    expect(p.scores).toEqual({ 'james-phone': 7.5, 'wall-display': 6, 'new-t3-user': 6.5, 'accessibility-reviewer': 5.5, 'visual-designer': 8.5 })
    expect(p.mean).toBe(6.8)
  })

  it('keeps the personas in panel order', () => {
    expect(Object.keys(panel([1, 2, 3, 4, 5]).scores)).toEqual(IDS)
  })

  it('rejects an empty list of reports', () => {
    expect(() => panelOf([])).toThrow(/no report/)
  })
})

describe('keepVerdict', () => {
  const before = panel([6, 6, 6, 6, 6])

  it('keeps a change that raises the mean with no persona down', () => {
    expect(keepVerdict(before, panel([7, 6, 6, 6, 6])).keep).toBe(true)
  })

  it('reverts a change that leaves the mean where it was', () => {
    expect(keepVerdict(before, panel([6, 6, 6, 6, 6])).keep).toBe(false)
  })

  it('reverts a change that lowers the mean', () => {
    expect(keepVerdict(before, panel([5, 6, 6, 6, 6])).keep).toBe(false)
  })

  it('keeps a change in which one persona falls by exactly 1 while the mean rises', () => {
    expect(keepVerdict(before, panel([5, 8, 8, 6, 6])).keep).toBe(true)
  })

  it('reverts a change in which one persona falls by more than 1, even with the mean up', () => {
    expect(keepVerdict(before, panel([4.5, 9, 9, 6, 6])).keep).toBe(false)
  })

  it('reverts a change whose panel lacks a persona the kept panel has', () => {
    const { 'wall-display': _gone, ...rest } = panel([9, 9, 9, 9, 9]).scores
    expect(keepVerdict(before, { mean: 9, scores: rest }).keep).toBe(false)
  })
})

describe('meetsBar', () => {
  it('needs every persona at the bar or above', () => {
    expect(meetsBar(panel([7, 7, 7, 7, 7]), 7)).toBe(true)
    expect(meetsBar(panel([9, 9, 9, 9, 6.99]), 7)).toBe(false)
  })
})

describe('changePrompt', () => {
  const reports = [report('frame-live-1280x800.png', [8, 5, 7, 6, 9])]

  it('names each persona under the bar with its findings and leaves the others out', () => {
    const brief = changePrompt(FRAME_TARGET, reports, 7)
    expect(brief).toContain('wall-display')
    expect(brief).toContain('wall-display sees frame-live-1280x800.png')
    expect(brief).toContain('accessibility-reviewer')
    expect(brief).not.toContain('james-phone sees')
    expect(brief).not.toContain('visual-designer sees')
  })

  it('names the editable directory and the limits a change must keep', () => {
    const brief = changePrompt(FRAME_TARGET, reports, 7)
    expect(brief).toContain('src/frame/page/')
    expect(brief).toContain('500')
    expect(brief).toContain('14 px')
    expect(brief).toContain('24 px')
    expect(brief).toMatch(/Chrome 44/)
    expect(brief).toMatch(/data/)
  })
})

describe('the picker target', () => {
  it('is a loop target that shoots the typical scene and edits only the page source', () => {
    expect(LOOP_TARGETS.picker).toBe(PICKER_TARGET)
    expect(PICKER_TARGET).toMatchObject({ name: 'picker', shotPrefix: 'picker-typical', editDir: 'src/page/' })
  })

  it('guards a kept change with the layout and page-html tests, so a CSS edit that breaks a measured track is reverted (#2880)', () => {
    expect(PICKER_TARGET.guard).toEqual(expect.arrayContaining(['tests/unit/layout-css.test.ts', 'tests/unit/page-html.test.ts']))
  })

  // The v2 cutover deleted page-rows.test.tsx and page-row-pending.test.tsx; a guard that names a missing file fails with "No test files found" and reverts every kept change.
  it('names only test files and source files that exist', () => {
    for (const target of Object.values(LOOP_TARGETS)) {
      for (const file of target.guard.filter((arg) => arg.startsWith('tests/'))) expect(existsSync(file), `${target.name} guard ${file}`).toBe(true)
      for (const file of target.limits.join(' ').match(/`([\w/.-]+\.tsx?)`/g)?.map((m) => m.slice(1, -1)) ?? []) expect(existsSync(`src/page/${file}`) || existsSync(file), `${target.name} limits name ${file}`).toBe(true)
    }
  })

  it('briefs the change to keep the rows, their text and their buttons, and to put only decisions in Blocked on you', () => {
    const brief = changePrompt(PICKER_TARGET, [report('picker-typical-390x844.png', [4, 8, 8, 8, 8])], 7)
    expect(brief).toContain('src/page/')
    expect(brief).toContain('james-phone')
    expect(brief).toMatch(/Do not change which rows show/)
    expect(brief).toMatch(/\.css/)
    expect(brief).toContain('Blocked on you')
  })
})
