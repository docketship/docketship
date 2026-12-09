// docketship#3656: the owner flagged the card for docketship#3544 as "improperly structured answer". The thread parked its question as one bullet:
// the question, its context, `Options: (a) ...; (b) ...; (c) ...` and `Claude's default: (b), because ...`. The card showed the whole bullet as its question
// and said "The thread gave no recommendation" beside a bullet that named one.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import type { Presentation, RowState } from '../../../src/core/model.js'

const pres = (label: string, ops: string[]): Presentation => ({ section: 'needs-you', label, actions: ops.map((op) => ({ op })) } as unknown as Presentation)
const needsOwner = (detail: string): RowState => ({ kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail } }) as unknown as RowState

// The bullet from docketship#3544's `## Parked`, word for word.
const BULLET = 'Which key replaces `denylist:<line>` in `tests/.leak-allow`? `tests/.leak-allow` is committed to the tree, so the key cannot carry the pattern text, and a plain hash of a short owner name is reversible by guessing. Options: (a) key on a hash of the pattern text (stable across machines, reversible for a first name); (b) key on `denylist` alone, so an allow entry covers any denylist hit in its path (no per-pattern precision; the entry is already path-scoped); (c) key on a label read from the denylist file (needs a format change to a file this story\'s Won\'t forbids editing). Claude\'s default: (b), because it needs no pattern-derived value in the tree and meets the Done-when test.'

const card = (detail: string) => decisionFor(needsOwner(detail), pres(detail, ['answer', 'close', 'open-issue']), { title: 'leak-allow entries key on a denylist line number that differs between the owner\'s Macs' })

describe('a parked bullet that lists lettered options', () => {
  it('asks the one question sentence, and moves the context to the why line', () => {
    const d = card(BULLET)
    expect(d.question).toBe('Which key replaces `denylist:<line>` in `tests/.leak-allow`?')
    expect(d.why).toContain('is committed to the tree')
    expect(d.why).not.toContain('Options:')
  })

  it('keeps only the thread\'s context in the why line, with no boilerplate about the buttons below it', () => {
    const d = card(BULLET)
    expect(d.why).toBe('`tests/.leak-allow` is committed to the tree, so the key cannot carry the pattern text, and a plain hash of a short owner name is reversible by guessing.')
  })

  it('turns each lettered option into a choice, the recommended one first and marked', () => {
    const d = card(BULLET)
    expect(d.questions).toHaveLength(1)
    const choices = d.questions![0]!.options
    expect(choices.map((o) => o.label)).toEqual(['key on `denylist` alone (Recommended)', 'key on a hash of the pattern text', 'key on a label read from the denylist file'])
    expect(choices[0]!.description).toContain('no per-pattern precision')
    // The owner, 2026-11-18: the description holds what the label leaves out, never the label again.
    expect(choices.map((o) => o.description)).toEqual([
      'An allow entry covers any denylist hit in its path (no per-pattern precision; the entry is already path-scoped)',
      'Stable across machines, reversible for a first name',
      'Needs a format change to a file this story\'s Won\'t forbids editing',
    ])
    expect(d.questions![0]!.multiSelect).toBe(false)
  })

  it('carries the thread\'s own default as the recommendation, opening with the option label', () => {
    const d = card(BULLET)
    expect(d.recommendation).toBe('key on `denylist` alone. It needs no pattern-derived value in the tree and meets the Done-when test.')
    expect(d.recommendation).not.toMatch(/gave no recommendation/)
  })

  it('leaves a bullet with fewer than two lettered options as the plain question', () => {
    const ask = 'Which name should the flag use? Options: (a) --quiet. Claude\'s default: (a), because it matches the CLI.'
    const d = card(ask)
    expect(d.question).toBe(ask)
    expect(d.questions).toBeUndefined()
  })

  it('lists the options and invents no recommendation when the bullet names no default', () => {
    const d = card('Which key replaces the line number? Options: (a) hash the pattern; (b) key on the word denylist.')
    expect(d.question).toBe('Which key replaces the line number?')
    expect(d.questions![0]!.options.map((o) => o.label)).toEqual(['hash the pattern', 'key on the word denylist'])
    expect(d.recommendation).toBeUndefined()
  })
})
