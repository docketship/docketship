// FRAME-9 (#1723): `problemsOf()` names what to fix or decide, from facts the bridge already put in `/api/rows`.
import { describe, expect, it } from 'vitest'
import type { BusyWork, Facts, RowState } from '../../src/core/model.js'
import { buildFrame } from '../../src/frame/build-frame.js'
import { makeHealth, makeRow } from '../helpers/page-row.js'
import type { PageRow } from '../../src/core/page-rows-types.js'

const NOW = new Date('2026-11-02T18:32:00.000Z')
const MIN = 60_000
const thread = { threadId: 'dk.x.1' }
const idleWith = (facts: Facts): RowState => ({ kind: 'idle', facts, t3: 'ok' })
const busy = (work: BusyWork, facts: Facts = { kind: 'ready' }): RowState => ({ kind: 'busy', work, facts })
const prRow = (n: number, facts: Facts, over: Partial<PageRow> = {}) => makeRow({ n, kind: 'pr', state: idleWith(facts), over })
const storyRow = (n: number, work: BusyWork, over: Partial<PageRow> = {}) => makeRow({ n, kind: 'story', state: busy(work), over: { threadMachine: 'This machine', ...over } })
const problems = (rows: PageRow[]) =>
  buildFrame({ now: NOW, localLabel: 'Alpha', rows: { rows, health: makeHealth({}) }, activity: { machines: [] } }).problems
const stalledAt = (min: number): BusyWork => ({ kind: 'stalled', thread, since: new Date(NOW.getTime() - min * MIN).toISOString() } as BusyWork)

describe('frame problems', () => {
  it('maps each fact to its kind', () => {
    const rows = [
      prRow(1, { kind: 'red', why: ['checks'] }),
      prRow(2, { kind: 'needs-review', holds: [] }),
      storyRow(3, { kind: 'asking', thread, question: 'Which port?' }),
      storyRow(4, stalledAt(30)),
      storyRow(5, { kind: 'failed', why: 't3-rejected', at: new Date(NOW.getTime() - 5 * MIN).toISOString() } as BusyWork),
    ]
    expect(problems(rows).map((p) => [p.kind, p.ref])).toEqual([
      ['ci', 'o/r#1'],
      ['failed', 'o/r#5'],
      ['stalled', 'o/r#4'],
      ['waiting', 'o/r#3'],
      ['pr', 'o/r#2'],
    ])
  })

  it('ignores a failed launch older than the 6 h window and a red PR without checks', () => {
    const rows = [
      storyRow(5, { kind: 'failed', why: 'worktree', at: new Date(NOW.getTime() - 7 * 60 * MIN).toISOString() } as BusyWork),
      prRow(6, { kind: 'red', why: ['conflict'] }),
    ]
    expect(problems(rows)).toEqual([])
  })

  it('lists a ref once, as ci, when a stalled story has a red-checks PR that closes it', () => {
    const rows = [storyRow(10, stalledAt(40)), prRow(11, { kind: 'red', why: ['checks'] }, { closes: ['o/r#10'] })]
    expect(problems(rows)).toEqual([{ kind: 'ci', ref: 'o/r#10', envId: 'alpha', ageMin: null }])
  })

  it('sorts oldest first within a kind, null age last', () => {
    const rows = [storyRow(1, stalledAt(10)), storyRow(2, stalledAt(90)), storyRow(3, { kind: 'stalled', thread, since: 'garbage' } as BusyWork)]
    expect(problems(rows).map((p) => p.ref)).toEqual(['o/r#2', 'o/r#1', 'o/r#3'])
  })

  it('carries no title text', () => {
    const rows = [prRow(1, { kind: 'red', why: ['checks'] }, { title: 'SECRET-TITLE', about: 'SECRET-TITLE' }), storyRow(2, stalledAt(3), { title: 'SECRET-TITLE' })]
    expect(JSON.stringify(problems(rows))).not.toContain('SECRET-TITLE')
  })
})
