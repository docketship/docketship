// docketship#4616: the owner flagged "The last thread said the Done-when holds. Close the story?" on a story with four unticked Done-when lines that the hub itself was holding open.
// A thread's finished ending ticks no line, so the card states what the hub read: the unticked lines and the hold.
import { describe, expect, it } from 'vitest'
import { cardContractProblems } from '../../../src/core/card-contract.js'
import type { Decision, Row } from '../../../src/core/model.js'
import { doneClaimedRow, OPEN_LINES_BODY } from '../../helpers/done-claimed-card.js'

const cardOf = (row: Row): Decision => {
  if (row.presentation.decision === undefined) throw new Error('no card')
  return row.presentation.decision
}

describe('the card of a story whose last build thread ended as finished', () => {
  it('counts the unticked Done-when lines, lists only those, and names the hold', () => {
    const row = doneClaimedRow(OPEN_LINES_BODY, 2)
    // A thread opened on the card reads `detail` in its context bundle, so it claims nothing about the Done-when either.
    expect(row.state.facts).toMatchObject({ kind: 'needs-owner', need: 'done-claimed', detail: expect.stringMatching(/^the last build thread ended as finished; held for /) })
    const card = cardOf(row)
    expect(card.question).toBe('Close the story with 3 of its 5 Done-when lines still unticked?')
    expect(card.story?.doneWhen.map((l) => l.text)).toEqual([
      'the supplier downloads the large object and the times go on the issue',
      'the last two releases are uploaded through the transfer page',
      'pnpm lint exits 0',
    ])
    expect(card.story?.outcome).toBe('')
    expect(card.why).toContain('The lines still unticked are listed under Done when.')
    expect(card.why).toContain('The hub did not close the story itself: the story has an unaccepted owner sign-off Done-when item.')
    expect(JSON.stringify(card)).not.toMatch(/Done-when holds|claimed the work is complete/)
    expect(card.options.map((o) => o.op)).toEqual(['close'])
    expect(card.pick).toBeUndefined()
    expect(cardContractProblems(card)).toEqual([])
  })

  it('names the hold when no line is unticked, and does not say the Done-when holds', () => {
    const card = cardOf(doneClaimedRow('## Done when\n\n- [x] test: the card renders\n', 0, { risk: 'high' }))
    expect(card.question).toBe('Close the story now that its last build thread ended as finished?')
    expect(card.story).toBeUndefined()
    expect(card.why).toContain('The hub did not close the story itself: the story scope risk is high.')
    expect(card.why).toContain('does not show that the Done-when holds')
    expect(cardContractProblems(card)).toEqual([])
  })

  it('names no hold on a story the hub closes itself, and counts no line that has no checkbox', () => {
    const card = cardOf(doneClaimedRow('## Done when\n\n- test: the card renders\n', 0))
    expect(card.question).toBe('Close the story now that its last build thread ended as finished?')
    expect(card.story).toBeUndefined()
    expect(card.why).not.toContain('did not close')
  })

  it('(#220) says all N when every Done-when line is unticked, and never "2 of its 2"', () => {
    const card = cardOf(doneClaimedRow('## Done when\n\n- [ ] test: the card renders\n- [ ] cmd: `pnpm lint` exits 0\n', 0))
    expect(card.question).toBe('Close the story with all 2 of its Done-when lines still unticked?')
  })

  it('writes the singular for a story with one Done-when line', () => {
    const card = cardOf(doneClaimedRow('## Done when\n\n- [ ] test: the card renders\n', 0))
    expect(card.question).toBe('Close the story with its 1 Done-when line still unticked?')
  })
})
