// docketship#2957 (reqts/picker-home-redesign.md, piece 7): the one-line summary at the right of each home card, and the rule for which cards have nothing to show.
import { describe, expect, it } from 'vitest'
import { ownerQueue } from '../../../src/core/attention.js'
import { backlogSummary, healthSummary, needsCardSummary, needsSummary, paceSummary } from '../../../src/core/home-summary.js'

const machine = (name: string, state: 'ok' | 'hot', slots: { total: number; busy: number; reserved: number } | null) => ({ machine: name, state, slots })

describe('healthSummary', () => {
  it('names the hot machine and counts the open slots across machines', () => {
    expect(healthSummary([machine('alpha.local', 'hot', { total: 4, busy: 1, reserved: 2 }), machine('beta', 'ok', { total: 4, busy: 2, reserved: 0 })])).toBe('Alpha hot · 3 open')
  })
  it('says OK when no machine is hot, and leaves out slots a machine does not report', () => {
    expect(healthSummary([machine('beta', 'ok', null)])).toBe('OK')
  })
  it('names every hot machine', () => {
    expect(healthSummary([machine('alpha', 'hot', null), machine('beta', 'hot', null)])).toBe('Alpha, Beta hot')
  })
  // The owner, 2026-11-25: a machine down leads the line, so the card never reads OK while one is gone.
  it('names each down machine first, with or without machines up', () => {
    expect(healthSummary([], ['host-c.local', 'host-d.local'])).toBe('Host-c, Host-d down')
    expect(healthSummary([machine('alpha', 'hot', { total: 4, busy: 1, reserved: 2 })], ['host-c.local'])).toBe('Host-c down · Alpha hot · 1 open')
  })
  it('is empty text for no machines', () => {
    expect(healthSummary([])).toBe('')
  })
})

describe('paceSummary', () => {
  const chip = (state: 'ok' | 'off' | 'learning') => ({ state })
  it('reads the off-normal count pills out of all count pills, and a flagged CI pill alone as CI off normal', () => {
    expect(paceSummary([chip('off'), chip('ok'), chip('learning')], 1)).toBe('1 of 3 off normal')
    expect(paceSummary([chip('ok'), chip('ok')], 2)).toBe('2 CI off normal')
  })
  it('says on pace when every chip is green', () => {
    expect(paceSummary([chip('ok'), chip('ok')], 0)).toBe('on pace')
  })
  it('says learning when no chip has a normal yet', () => {
    expect(paceSummary([chip('learning'), chip('learning')], 0)).toBe('learning')
  })
  it('is empty text with no chips at all', () => {
    expect(paceSummary([], 0)).toBe('')
  })
})

describe('backlogSummary', () => {
  it('reads the days of work left', () => {
    expect(backlogSummary({ days: 9, epics: 2 })).toBe('9 days left')
    expect(backlogSummary({ days: 1, epics: 1 })).toBe('1 day left')
  })
  it('says no pace yet while no story was done per day but epics remain', () => {
    expect(backlogSummary({ days: null, epics: 2 })).toBe('no pace yet')
  })
  it('is empty text with no days and no epics', () => {
    expect(backlogSummary({ days: null, epics: 0 })).toBe('')
  })
})

describe('needsCardSummary and ownerQueue (#3322)', () => {
  it('reads waiting rows then bugs, and falls back to answers and bugs when nothing waits', () => {
    expect(needsCardSummary(3, 5, 2)).toBe('3 waiting · 2 bugs')
    expect(needsCardSummary(1, 0, 1)).toBe('1 waiting · 1 bug')
    expect(needsCardSummary(2, 0, 0)).toBe('2 waiting')
    expect(needsCardSummary(0, 5, 2)).toBe('5 answers · 2 bugs')
    expect(needsCardSummary(0, 0, 0)).toBe('')
  })
  it('keeps the owner\'s rows in answer, approve, review, verify, close order and drops fix rows', () => {
    const row = (need: string, updatedAt: string) => ({ repo: 'o/r', presentation: { need }, updatedAt })
    const queue = ownerQueue([row('close', 'a'), row('fix', 'b'), row('answer', 'd'), row('answer', 'c'), row('review', 'e')])
    expect(queue.map((r) => `${r.presentation.need}:${r.updatedAt}`)).toEqual(['answer:c', 'answer:d', 'review:e', 'close:a'])
  })
})

describe('needsSummary', () => {
  it('joins the answers and the bugs, leaving out a zero', () => {
    expect(needsSummary(5, 2)).toBe('5 answers · 2 bugs')
    expect(needsSummary(1, 0)).toBe('1 answer')
    expect(needsSummary(0, 1)).toBe('1 bug')
    expect(needsSummary(0, 0)).toBe('')
  })
})

