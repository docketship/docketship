// docketship#3879: a "Blocked on #N" chain ends at its root row; a root nothing automatic moves, older than 24 h, is flagged with the stories it holds.
import { describe, expect, it } from 'vitest'
import { rootBlockers, type ChainRow } from '../../../packages/core/src/index.ts'
import type { Facts, IssueRef, RowState } from '../../../src/core/model.js'
import { touchpointCounts, type TouchpointRow } from '../../../src/core/touchpoints.js'

const now = new Date('2026-11-19T12:00:00.000Z')
const OLD = '2026-11-17T12:00:00.000Z'
const idle = (facts: Facts): RowState => ({ kind: 'idle', facts, t3: 'ok' })
const blockedOn = (...refs: string[]): IssueRef[] => refs.map((ref) => ({ ref, state: 'open' as const }))
const story = (n: number, over: Partial<ChainRow> = {}): ChainRow => ({
  key: `story:o/r#${n}`, kind: 'story', blockedBy: [], since: OLD, state: idle({ kind: 'blocked', refs: [] }), ...over,
})
const approveStory = (n: number, over: Partial<ChainRow> = {}): ChainRow => story(n, { state: idle({ kind: 'needs-owner', need: 'approve', detail: '' }), ...over })
const pr = (n: number, facts: Facts, over: Partial<ChainRow> = {}): ChainRow => ({ key: `pr:o/r#${n}`, kind: 'pr', blockedBy: [], since: OLD, state: idle(facts), ...over })

describe('rootBlockers', () => {
  it('reports PR C (red, Fix spent) as a root holding 2 stories, and names it as the root of A and B', () => {
    const a = story(1, { blockedBy: blockedOn('o/r#2') })
    const b = story(2, { blockedBy: blockedOn('o/r#3') })
    const c = pr(3, { kind: 'red', why: ['checks'] }, { fixExhausted: true })
    const out = rootBlockers([a, b, c], now)
    expect(out.roots).toEqual([{ key: 'pr:o/r#3', holds: 2, held: ['story:o/r#1', 'story:o/r#2'], since: OLD }])
    expect(out.rootOf).toEqual({ 'story:o/r#1': ['pr:o/r#3'], 'story:o/r#2': ['pr:o/r#3'] })
  })

  it('flags a root story in a state whose exit is none', () => {
    const out = rootBlockers([story(1, { blockedBy: blockedOn('o/r#2') }), approveStory(2)], now)
    expect(out.roots.map((r) => [r.key, r.holds])).toEqual([['story:o/r#2', 1]])
  })

  it('does not flag a root with an automatic exit: a red PR with a Fix left, an auto-merge timer, a running thread', () => {
    const held = (n: number) => story(n, { blockedBy: blockedOn('o/r#9') })
    expect(rootBlockers([held(1), pr(9, { kind: 'red', why: ['checks'] })], now).roots).toEqual([])
    expect(rootBlockers([held(1), pr(9, { kind: 'auto', mergesAt: '2026-11-20T00:00:00.000Z' })], now).roots).toEqual([])
    const busy: RowState = { kind: 'busy', work: { kind: 'running' } as never, facts: { kind: 'in-review', prs: [] } }
    expect(rootBlockers([held(1), pr(9, { kind: 'mergeable' }, { state: busy })], now).roots).toEqual([])
  })

  it('does not flag a root changed within 24 h or one with no change time', () => {
    const held = story(1, { blockedBy: blockedOn('o/r#2') })
    expect(rootBlockers([held, approveStory(2, { since: '2026-11-19T00:00:00.000Z' })], now).roots).toEqual([])
    expect(rootBlockers([held, approveStory(2, { since: null })], now).roots).toEqual([])
  })

  it('ends the walk at a closed ref and at a ref with no row', () => {
    const closed = story(1, { blockedBy: [{ ref: 'o/r#2', state: 'closed' }] })
    const missing = story(3, { blockedBy: blockedOn('o/r#99') })
    expect(rootBlockers([closed, approveStory(2), missing], now)).toEqual({ roots: [], rootOf: {} })
  })

  it('ends the walk at a cycle without naming a root', () => {
    const a = story(1, { blockedBy: blockedOn('o/r#2') })
    const b = story(2, { blockedBy: blockedOn('o/r#1') })
    expect(rootBlockers([a, b], now)).toEqual({ roots: [], rootOf: {} })
  })

  it('counts a root once when two paths reach it', () => {
    const a = story(1, { blockedBy: blockedOn('o/r#2', 'o/r#3') })
    const b = story(2, { blockedBy: blockedOn('o/r#4') })
    const c = story(3, { blockedBy: blockedOn('o/r#4') })
    const out = rootBlockers([a, b, c, approveStory(4)], now)
    expect(out.roots.map((r) => [r.key, r.holds])).toEqual([['story:o/r#4', 3]])
    expect(out.rootOf['story:o/r#1']).toEqual(['story:o/r#4'])
  })
})

// docketship#3865: touchpointCounts builds each red PR row's `fixExhausted` from its Fix note, so exit `none` (a stalled root) needs a spent cap and exit `fix-scan` stays for a Fix that never started.
describe('touchpointCounts root blockers on a red PR', () => {
  const REPO = 'o/r'
  const red = (fixNote?: string): TouchpointRow & { repo: string } => ({
    key: 'pr:o/r#3', kind: 'pr', repo: REPO, labels: [], closes: ['o/r#1'], blockedBy: [], state: idle({ kind: 'red', why: ['checks'] }), filedAt: OLD, updatedAt: OLD,
    presentation: { section: 'needs-you', need: 'fix', label: 'Red: checks failing' }, ...(fixNote === undefined ? {} : { fixNote }),
  })
  const held: TouchpointRow & { repo: string } = {
    key: 'story:o/r#1', kind: 'story', repo: REPO, labels: ['approved'], closes: [], blockedBy: blockedOn('o/r#3'), state: idle({ kind: 'blocked', refs: [] }), filedAt: OLD, updatedAt: OLD,
    presentation: { section: 'held', label: 'Blocked on #3' },
  }

  it('reads exit none, so the PR is a stalled root, for a spent Fix note', () => {
    const counts = touchpointCounts([held, red('3 Fix launches spent')], new Set(), now)[REPO]!
    expect(counts.rootBlockers.map((r) => r.key)).toEqual(['pr:o/r#3'])
    expect(counts.classes['root-blocker']).toBe(1)
  })

  it('reads exit fix-scan, so the PR is no root, for a launch-fault note and for no note', () => {
    for (const note of ['Fix thread failed: T3 refused the launch', undefined]) {
      const counts = touchpointCounts([held, red(note)], new Set(), now)[REPO]
      expect(counts?.rootBlockers ?? []).toEqual([])
      expect(counts?.classes['root-blocker'] ?? 0).toBe(0)
    }
  })
})
