// docketship#4067: the cards the owner approved on 2026-11-24 (tests/fixtures/needs-sheet-2026-11-24.json) are the words of the live cards. Each card class (sign-offs, by hand, decide, merge holds, red PRs,
// cleared) is checked against the 2026-11-24 hub snapshot (tests/fixtures/needs-live-2026-11-24.json): the card's row carries the sheet's question, why, chips, steps, recommendation and options.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import { withApprovedCards, type ApprovedCard } from '../../../src/core/approved-cards.js'
import { setOwner } from '../../../src/core/owner.js'
import type { Presentation, Row, RowState } from '../../../src/core/model.js'
import sheet from '../../fixtures/needs-sheet-2026-11-24.json' with { type: 'json' }
import live from '../../fixtures/needs-live-2026-11-24.json' with { type: 'json' }

setOwner({ login: 'owner', name: 'Owner Name' })
const cards = sheet as unknown as ApprovedCard[]
type LiveRow = { key: string; kind: string; repo: string; title: string; fixNote: string | null; state: RowState; presentation: Presentation }
const rows = (live as unknown as LiveRow[]).map((r) => {
  const { decision: _d, ...pres } = r.presentation as Presentation & { decision?: unknown }
  const p = pres as Presentation
  return { ...r, presentation: { ...p, decision: decisionFor(r.state, p, { title: r.title, ...(r.fixNote === null ? {} : { fixNote: r.fixNote }) }) } } as unknown as Pick<Row, 'key' | 'repo' | 'presentation'> & LiveRow
})
const served = withApprovedCards(rows, cards)
const byKey = new Map(served.map((r) => [r.key, r]))
const repoOf = (name: string): string => (name === 'docketship' ? 'docketship/docketship' : 'example/prediction')
const keysOf = (card: ApprovedCard): string[] => rows.filter((r) => card.refs.some((ref) => r.repo === repoOf(ref.repo) && r.key.endsWith(`#${ref.number}`) && (card.group === 'gone' || r.key.startsWith(ref.pr ? 'pr:' : ref.pr === false ? '' : '')))).map((r) => r.key)

const GROUPS: Array<[ApprovedCard['group'], string]> = [['sign', 'sign-offs'], ['hand', 'by hand'], ['decide', 'decide'], ['merge', 'merge holds'], ['red', 'red PRs'], ['gone', 'cleared']]

describe('the 2026-11-24 sheet', () => {
  it('has the 45 cards of the six classes', () => {
    expect(cards.length).toBe(45)
    expect(new Set(cards.map((c) => c.group))).toEqual(new Set(GROUPS.map(([g]) => g)))
  })
})

for (const [group, name] of GROUPS.filter(([g]) => g !== 'gone')) {
  describe(`${name}: the live card reads as the sheet`, () => {
    it.each(cards.filter((c) => c.group === group).map((c) => [c.head, c] as const))('%s', (_head, card) => {
      const carrier = keysOf(card).map((k) => byKey.get(k)!).find((r) => r.presentation.decision?.approved !== undefined)
      expect(carrier, `no live row carries the card ${card.head}`).toBeDefined()
      const d = carrier!.presentation.decision!
      expect(carrier!.presentation.section).toBe('needs-you')
      expect(d.question).toBe(card.question)
      expect(d.why).toBe(card.why ?? '')
      expect(d.approved!.head).toBe(card.head)
      expect(d.approved!.meta).toBe(card.meta)
      expect(d.approved!.chips).toEqual(card.chips ?? [])
      expect(d.approved!.steps).toEqual(card.steps ?? [])
      expect(d.approved!.recommendation).toBe(card.recommendation)
      expect(d.approved!.options.map((o) => o.label)).toEqual(card.options)
    })
    it('folds every other row the card names into the carrier', () => {
      for (const card of cards.filter((c) => c.group === group)) {
        const named = keysOf(card)
        const carrying = named.filter((k) => byKey.get(k)!.presentation.decision?.approved !== undefined)
        expect(carrying.length, card.head).toBe(named.length === 0 ? 0 : 1)
        for (const k of named.filter((k) => !carrying.includes(k))) expect(byKey.get(k)!.presentation.section, k).not.toBe('needs-you')
      }
    })
  })
}

describe('cleared: the live card drops', () => {
  it.each(cards.filter((c) => c.group === 'gone').map((c) => [c.head, c] as const))('%s', (_head, card) => {
    for (const k of keysOf(card)) {
      expect(byKey.get(k)!.presentation.section, k).toBe('done')
      expect(byKey.get(k)!.presentation.label).toBe(card.question)
    }
  })
})

describe('the options of a card', () => {
  it('press the row action the label names when the row offers it, else send the label as text', () => {
    const red = cards.find((c) => c.head === 'RED · PR #1156')!
    const row = byKey.get(keysOf(red)[0]!)!
    const options = row.presentation.decision!.approved!.options
    expect(options).toEqual([{ label: 'Run a Fix by hand', op: 'fix' }, { label: 'Close PR', op: 'close-pr' }])
    // A thread that ended asking the owner offers no Fix action on its row (#1149), so its Fix option sends its label to the thread.
    const busy = byKey.get(keysOf(cards.find((c) => c.head === 'RED · PR #1149')!)[0]!)!
    expect(busy.presentation.decision!.approved!.options.map((o) => o.op)).toEqual([undefined, undefined])
    const hand = byKey.get(keysOf(cards.find((c) => c.head === 'BY HAND · #2246')!)[0]!)!
    expect(hand.presentation.decision!.approved!.options.map((o) => o.op)).toEqual([undefined, undefined, undefined])
  })
})
