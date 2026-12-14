import { readdirSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cardQuestions, cardContractProblems, cardRecommendation } from '../../src/core/card-contract.js'
import { cardLintProblems } from '../../src/core/card-lint.js'
import { renderNeedsCardText } from '../../src/core/card-plain-text.js'
import { setOwner, type Owner } from '../../src/core/owner.js'
import { buildRow, OWNER_NAME, SHAPES } from '../fixtures/cards/shapes.js'

// docketship#212: every Needs-you card shape renders as 76-column plain text, committed under tests/fixtures/cards/golden/. `-u` rewrites the goldens.
// Each card also passes the card contract, the card lint, and the button-pick invariant: a card that shows a recommendation shows the button it names.
const FIXTURE_OWNER: Owner = { login: 'alex', name: OWNER_NAME }
let previousOwner: Owner
beforeAll(() => {
  previousOwner = setOwner(FIXTURE_OWNER)
})
afterAll(() => {
  setOwner(previousOwner)
})

const GOLDEN = new URL('../fixtures/cards/golden/', import.meta.url)
const OPTS = { ownerNames: [OWNER_NAME] }

describe('docketship#212: Needs-you card goldens', () => {
  it('covers at least 45 distinct shapes with distinct slugs', () => {
    expect(SHAPES.length).toBeGreaterThanOrEqual(45)
    expect(new Set(SHAPES.map((s) => s.slug)).size).toBe(SHAPES.length)
  })

  SHAPES.forEach((shape, index) => {
    describe(shape.slug, () => {
      const row = (): ReturnType<typeof buildRow> => buildRow(shape, index)
      it('is a needs-you card with a decision', () => {
        const r = row()
        expect(r.presentation.section).toBe('needs-you')
        expect(r.presentation.decision).toBeDefined()
      })
      it('renders the golden text byte for byte, within 76 columns', async () => {
        const text = renderNeedsCardText(row(), OPTS)
        const long = text.split('\n').filter((line) => line.length > 76 && !/^\s+\S+$/.test(line))
        expect(long).toEqual([])
        await expect(text).toMatchFileSnapshot(`../fixtures/cards/golden/${shape.slug}.txt`)
      })
      it('holds the card contract and the card lint', () => {
        const r = row()
        const d = r.presentation.decision!
        expect(cardContractProblems(d, r.presentation.actions)).toEqual([])
        expect(cardLintProblems(d, { ownerNames: [OWNER_NAME], hasThread: r.threadUrl != null || r.state.kind === 'busy' || r.presentation.need === 'answer' })).toEqual([])
      })
      it('shows the button a recommendation names (R4)', () => {
        const r = row()
        const d = r.presentation.decision!
        const text = renderNeedsCardText(r, OPTS)
        if (d.task === undefined && d.approved === undefined && d.lesson === undefined && cardRecommendation(d) !== null) expect(text).toMatch(/CLAUDE'S PICK|RUN THIS/)
        // A card of structured questions marks at most one choice per question.
        for (const q of cardQuestions(d)) expect(q.choices.filter((c) => c.recommended === true).length).toBeLessThanOrEqual(1)
      })
    })
  })

  it('has one golden file per shape and no stray golden', () => {
    const files = readdirSync(GOLDEN).filter((f) => f.endsWith('.txt')).map((f) => f.slice(0, -4)).sort()
    expect(files).toEqual(SHAPES.map((s) => s.slug).sort())
  })
})
