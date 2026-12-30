// docketship#393: a done-check refusal (`untrusted body: #1`) leaves `docketship/done-when` pending on purpose, so no Fix thread starts.
// The one-hour stale-status rule must not turn that pending status red. Any other pending status still reads red after an hour.
import { describe, expect, it } from 'vitest'
import { prState } from '../../packages/core/src/index.ts'
import { prFacts } from '../../src/core/facts.js'
import type { PrSnapshot } from '../../src/core/model.js'
import { facts, lowRisk, now } from './pr-table/helpers.ts'

const TWO_HOURS_MS = 2 * 60 * 60 * 1000
const since = new Date(now.getTime() - TWO_HOURS_MS).toISOString()

const pending = (name: string, description: string | undefined): Partial<PrSnapshot> => ({
  checks: 'pending',
  pendingStatus: { name, since, ...(description === undefined ? {} : { description }) },
})

/** Both copies of the rule: `prFacts` in src/core/facts.ts and `prState` in packages/core/src/pr-rows.ts. */
const copies: Array<[string, (over: Partial<PrSnapshot>) => { kind: string }]> = [
  ['src/core/facts.ts prFacts', (over) => { const input = facts(over); return prFacts(input.pr, input.closedIssues, input.policy, now) }],
  ['packages/core/src/pr-rows.ts prState', (over) => prState(facts(over, lowRisk()), now)],
]

describe.each(copies)('stale pending status in %s (#393)', (_name, read) => {
  it('a docketship/done-when refusal pending for 2 hours does not read red', () => {
    expect(read(pending('docketship/done-when', 'untrusted body: #1')).kind).toBe('checking')
  })

  it('a refusal naming several refs does not read red', () => {
    expect(read(pending('docketship/done-when', 'untrusted body: #1, #2')).kind).toBe('checking')
  })

  it('a docketship/done-when status with another description, pending for 2 hours, reads red stale-status', () => {
    expect(read(pending('docketship/done-when', 'running 3 items')).kind).toBe('red')
  })

  it('a docketship/done-when status with no description, pending for 2 hours, reads red stale-status', () => {
    expect(read(pending('docketship/done-when', undefined)).kind).toBe('red')
  })

  it('a different status carrying the refusal text, pending for 2 hours, reads red stale-status', () => {
    expect(read(pending('moscow-review', 'untrusted body: #1')).kind).toBe('red')
  })

  it('a different status pending for 2 hours reads red stale-status', () => {
    expect(read(pending('moscow-review', 'waiting')).kind).toBe('red')
  })
})
