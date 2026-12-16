// docketship#4067: the cards the owner approved on 2026-11-24 (tests/fixtures/needs-sheet-2026-11-24.json) are the words of the live cards. Each card class (sign-offs, by hand, decide, merge holds, red PRs,
// cleared) is checked against the 2026-11-24 hub snapshot (tests/fixtures/needs-live-2026-11-24.json): the card's row carries the sheet's question, why, chips, steps, recommendation and options.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import { withApprovedCards, type ApprovedCard } from '../../../src/core/approved-cards.js'
import { secondPersonText } from '../../../src/core/card-lint.js'
import { setOwner } from '../../../src/core/owner.js'
import type { Presentation, Row, RowState } from '../../../src/core/model.js'
import sheet from '../../fixtures/needs-sheet-2026-11-24.json' with { type: 'json' }
import live from '../../fixtures/needs-live-2026-11-24.json' with { type: 'json' }

setOwner({ login: 'owner', name: 'Owner Name' })
const cards = sheet as unknown as ApprovedCard[]
// docketship#220: the card shows the sheet's words with tracker section names in plain words and the owner written as you.
const shown = (text: string): string => secondPersonText(text.replace(/`?## Parked`?/g, 'open questions').replace(/`?## Won['\u2019]t`?/g, 'scope rules').replace(/(?<=story['\u2019]s\s)Won['\u2019]t\b/g, 'scope rules'))
type LiveRow = { key: string; kind: string; repo: string; title: string; fixNote: string | null; state: RowState; presentation: Presentation }
const rows = (live as unknown as LiveRow[]).map((r) => {
  const { decision: _d, ...pres } = r.presentation as Presentation & { decision?: unknown }
  const p = pres as Presentation
  return { ...r, presentation: { ...p, decision: decisionFor(r.state, p, { title: r.title, ...(r.fixNote === null ? {} : { fixNote: r.fixNote }) }) } } as unknown as Pick<Row, 'key' | 'repo' | 'presentation'> & LiveRow
})
// docketship#284: a row whose thread is asking, or whose by-hand step sits idle, has moved past the sheet (tests/unit/core/card-parsers.test.ts covers that). This file checks the sheet's words laid over each
// snapshot row, so the rows are served without their state, as a row with no state is never stale on it.
const served = withApprovedCards(rows.map(({ state: _state, ...bare }) => bare), cards)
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
      expect(d.question).toBe(shown(card.question))
      expect(d.why).toBe(shown(card.why ?? ''))
      expect(d.approved!.head).toBe(shown(card.head))
      expect(d.approved!.meta).toBe(card.meta)
      expect(d.approved!.chips).toEqual(card.chips ?? [])
      expect(d.approved!.steps).toEqual((card.steps ?? []).map(shown))
      expect(d.approved!.recommendation).toBe(card.recommendation === undefined ? undefined : shown(card.recommendation))
      expect(d.approved!.options.map((o) => o.label)).toEqual(card.options.map(shown))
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

// docketship#220: an approved card's strings carry no tracker jargon and write the owner as you; an option's row action still keys on the label the sheet wrote.
describe('docketship#220: an approved card is cleaned of tracker jargon and third person', () => {
  const card: ApprovedCard = {
    group: 'decide', tone: 'ask', head: 'DECIDE · acme/widgets#5', meta: 'widgets · asked 12-01',
    question: 'Answer the `## Parked` question for the owner?',
    why: "The story's ## Won't says the owner decides. The epic’s Won’t holds it.",
    steps: ['Read `## Won’t` and the ## Parked list.'],
    recommendation: 'Merge. The owner reads the story\'s Won\'t first.',
    options: ['Merge', 'Hold until the owner replies'],
    refs: [{ repo: 'widgets', number: 5, pr: false }],
  }
  const row = {
    key: 'story:acme/widgets#5', repo: 'acme/widgets',
    presentation: { section: 'needs-you', actions: [{ op: 'merge' }], decision: { question: 'q', why: 'w', options: [] } },
  } as unknown as Pick<Row, 'key' | 'repo' | 'presentation'>

  it('rewrites Parked and Won\'t to plain words and the owner to you, and keeps the label that keys the row action', () => {
    const d = withApprovedCards([row], [card])[0]!.presentation.decision!
    expect(d.question).toBe('Answer the open questions question for you?')
    expect(d.why).toBe('The story\'s scope rules says you decide. The epic’s scope rules holds it.')
    expect(d.approved!.steps).toEqual(['Read scope rules and the open questions list.'])
    expect(d.approved!.recommendation).toBe('Merge. You read the story\'s scope rules first.')
    expect(d.approved!.options).toEqual([{ label: 'Merge', op: 'merge' }, { label: 'Hold until you reply' }])
    expect(JSON.stringify(d)).not.toMatch(/## Parked|## Won|Won['’]t|\bthe owner\b/)
  })
})
