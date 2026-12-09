// docketship#3795: a card's why names a fact its row holds (the owner-only class, the budget figures, the hold paths) and none of the stock phrases.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import type { Presentation, RowState } from '../../../src/core/model.js'

const pres = (label: string, ops: string[]): Presentation => ({ section: 'needs-you', label, actions: ops.map((op) => ({ op })) } as unknown as Presentation)
const idleOwner = (need: string, detail: string): RowState => ({ kind: 'idle', facts: { kind: 'needs-owner', need, detail } }) as unknown as RowState
/** The sentences a card's why used to carry in place of a fact. */
const STOCK_WHY: readonly RegExp[] = [
  /needs your answer before work continues/i,
  /^This row waits on you\.?$/i,
  /says this step is yours and stopped until it is done/i,
  /is marked as needing your input before work continues/i,
]
const stock = (why: string): boolean => STOCK_WHY.some((re) => re.test(why))

describe('the why of a card holds a fact of its row (#3795)', () => {
  it('names the owner-only class a bare tag or a matching question falls under', () => {
    const d = decisionFor(idleOwner('answer', 'Should the team spend $400 on the larger plan?'), pres('x', ['answer']), { title: 'Plan size' })
    expect(d.why).toContain('spend')
    expect(stock(d.why)).toBe(false)
  })

  // reqts/answer-pass-reads-tag.md: prediction#764. The tag is the class; the card says so instead of "no owner-only class".
  it.each([
    ['a leading class tag', 'Architecture. Create a key pair, a firewall rule and an IAM role in the dev AWS account. Yes, create them?'],
    ['an Owner-only line', 'Owner-only: architecture\nCreate a key pair, a firewall rule and an IAM role in the dev AWS account. Yes, create them?'],
  ])('names the owner-only class the thread tagged, with %s', (_shape, detail) => {
    const d = decisionFor(idleOwner('answer', detail), pres('x', ['answer']), { title: 'Dev AWS box' })
    expect(d.tag).toBe('architecture')
    expect(d.why).toContain('owner-only class "architecture"')
    expect(d.why).not.toContain('no owner-only class')
  })

  it('names the budget figures of a budget park', () => {
    const detail = 'docketship stopped spending on this story: its hour budget ran out (165.7 of 72 hours)'
    const d = decisionFor(idleOwner('answer', detail), pres('x', ['answer']), { title: 'Mirror' })
    expect(d.why).toContain('165.7 of 72 hours')
    expect(stock(d.why)).toBe(false)
  })

  it('names the hold paths of a held PR', () => {
    const state = { kind: 'idle', facts: { kind: 'needs-review', holds: ['touches infra/**', 'touches .github/workflows/**'] } } as unknown as RowState
    const d = decisionFor(state, pres('Review', ['review']), {})
    expect(d.why).toContain('infra/**')
    expect(d.why).toContain('.github/workflows/**')
    expect(stock(d.why)).toBe(false)
  })

  it('holds no stock phrase for a plain answer, a parked question with no context, a thread that waits on the owner, or a row no frame covers', () => {
    const plain = decisionFor(idleOwner('answer', 'Which database should the cache use?'), pres('x', ['answer']), { title: 'Cache' })
    const parked = decisionFor(idleOwner('answer', 'Which cache?\nA. Redis (default)\nB. Memcached'), pres('x', ['answer']), { title: 'Cache' })
    const waiting = decisionFor({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'waiting-on', text: 'Run the migration' } }, facts: { kind: 'ready' } } as unknown as RowState, pres('Run the migration', ['reply']), {})
    const other = decisionFor({ kind: 'idle', facts: { kind: 'ready' } } as unknown as RowState, { ...pres('Ready', ['open']), need: 'accept' } as Presentation, {})
    for (const d of [plain, parked, waiting, other]) {
      expect(d.why.length).toBeGreaterThan(0)
      expect(stock(d.why), d.why).toBe(false)
    }
  })
})
