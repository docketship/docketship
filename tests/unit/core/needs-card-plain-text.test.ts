// docketship#4067: no card question carries raw error output, a doubled period, a thread's WAITING ON line, a literal \n or a full SHA.
// Every fixture row that feeds src/core/decision.ts runs through `decisionFor`, and so does a matrix of hostile labels over every row state.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import type { Presentation, RowState } from '../../../src/core/model.js'
import { busyCases, idleCases } from '../../fixtures/row-states.js'
import live1124 from '../../fixtures/needs-live-2026-11-24.json' with { type: 'json' }

const BAD: ReadonlyArray<[string, RegExp]> = [
  ['Command failed', /Command failed/],
  ['a doubled period', /\.\./],
  ['WAITING ON', /WAITING ON/],
  ['a literal \\n', /\\n/],
  ['a 40-character SHA', /\b[0-9a-f]{40}\b/],
]
const flaws = (question: string): string[] => BAD.filter(([, re]) => re.test(question)).map(([name]) => name)

const SHA = 'bce6faa01dea383c55747557e4953d2451446814'
const HOSTILE = [
  `Run failed: Claude API unknown.`,
  `merge refused: Command failed: gh pr merge 1882 --repo o/r --auto --match-head-commit ${SHA} GraphQL: Auto merge is not allowed for this repository (enablePullRequestAutoMerge)`,
  `Red since the merge ask: checks failing; no Fix: Fix ended WAITING ON james: merge hold on PR #1149, which edits a path`,
  'May Claude restart the live hub on this Mac?\\n\\nWhy: the new memory settings only load on a restart.',
  `Answer needed on "refactor(hub): the hub serves ${SHA}"`,
]

const pres = (label: string, ops: string[] = ['reply', 'resume', 'retry', 'fix', 'close-pr', 'answer', 'review', 'merge']): Presentation =>
  ({ section: 'needs-you', need: 'answer', label, actions: ops.map((op) => ({ op })) }) as unknown as Presentation

describe('a card question over every row state and a hostile label', () => {
  const states: Array<[string, RowState]> = [
    ...idleCases().map(({ name, facts }): [string, RowState] => [name, { kind: 'idle', facts, t3: 'ok' } as unknown as RowState]),
    ...busyCases().map(({ name, work }): [string, RowState] => [name, { kind: 'busy', work, facts: { kind: 'red', why: ['checks'] } } as unknown as RowState]),
    ...busyCases().map(({ name, work }): [string, RowState] => [`${name} on a needs-owner story`, { kind: 'busy', work, facts: { kind: 'needs-owner', need: 'answer', detail: HOSTILE[3]! } } as unknown as RowState]),
  ]
  for (const label of HOSTILE) {
    it.each(states)(`reads plain for ${JSON.stringify(label.slice(0, 40))} in %s`, (_name, state) => {
      const d = decisionFor(state, pres(label), { fixNote: label })
      expect({ question: d.question, flaws: flaws(d.question) }).toEqual({ question: d.question, flaws: [] })
    })
  }
})

describe('every card of the 2026-11-24 live snapshot', () => {
  const rows = live1124 as unknown as Array<{ key: string; title: string; fixNote: string | null; state: RowState; presentation: Presentation }>
  it('has rows to check', () => expect(rows.length).toBeGreaterThan(40))
  it.each(rows.map((r) => [r.key, r] as const))('%s asks a plain question', (_key, r) => {
    const d = decisionFor(r.state, r.presentation, { title: r.title, ...(r.fixNote === null ? {} : { fixNote: r.fixNote }) })
    expect({ question: d.question, flaws: flaws(d.question) }).toEqual({ question: d.question, flaws: [] })
    expect(d.question.trim()).not.toBe('')
  })
})

describe('a thread note stays out of the question', () => {
  it('a red PR whose Fix ended WAITING ON james keeps the note under the card, not in the question', () => {
    const state = { kind: 'idle', facts: { kind: 'red', why: ['checks'], failing: [{ name: 'hygiene' }] }, t3: 'ok' } as unknown as RowState
    const d = decisionFor(state, pres('Red: checks failing', ['fix', 'close-pr']), { fixNote: 'Fix ended WAITING ON james: merge hold on PR #1149, which edits a path' })
    expect(d.question).not.toMatch(/WAITING ON/)
    expect(d.question).not.toMatch(/Fix ended/)
  })
})
