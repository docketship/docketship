// The owner, 2026-11-16: "The Review Needs flow still doesn't have a recommendation every time." Every needs-you card carries Claude's pick,
// and a card whose question is one vague phrase gets a sentence built from the facts. The strings below are the hub rows that sat in needs-you that day.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import type { Decision, Presentation, RowState } from '../../../src/core/model.js'

const pres = (label: string, ops: string[]): Presentation => ({ section: 'needs-you', label, actions: ops.map((op) => ({ op })) } as unknown as Presentation)
const needsOwner = (need: string, detail: string): RowState => ({ kind: 'idle', facts: { kind: 'needs-owner', need, detail } }) as unknown as RowState
const recOf = (d: Decision): string => d.recommendation ?? d.brief?.recommendation ?? ''

describe('a vague needs-you question gets a clear sentence from the facts', () => {
  it('docketship#3291 "needs-decision label": says no question was written and recommends Claude decide', () => {
    const d = decisionFor(needsOwner('answer', 'needs-decision label'), pres('Open question: needs-decision label', ['answer', 'close', 'open-issue']), { title: 'Picker shows stale epic counts' })
    expect(d.question).not.toContain('needs-decision label')
    expect(d.question).toContain('Picker shows stale epic counts')
    expect(d.question).toMatch(/no question/i)
    expect(d.pick).toBe('answer')
    expect(recOf(d)).toMatch(/^Answer in T3\. /)
  })

  it('prediction#589 "approve?": names the story, says what approving does, and carries a pick', () => {
    const d = decisionFor(needsOwner('answer', 'approve?'), pres('Open question: approve?', ['answer', 'approve', 'open-issue']), { title: 'Backtest the Q3 model' })
    expect(d.question).toBe('Approve the spec for "Backtest the Q3 model" so automation can build it?')
    expect(d.why).toMatch(/automation then builds it/)
    expect(d.pick).toBe('approve')
    expect(recOf(d)).toMatch(/^Approve\. /)
  })

  it('prediction#594 "Owner-only: spec-approval.": reads as a spec approval, not a bare tag', () => {
    const d = decisionFor(needsOwner('answer', 'Owner-only: spec-approval.'), pres('Owner-only: spec-approval.', ['answer', 'close']), { title: 'Score the weekly forecasts' })
    expect(d.question).not.toContain('spec-approval')
    expect(d.question).toContain('Approve the spec for "Score the weekly forecasts"')
    expect(d.pick).toBe('answer')
    expect(recOf(d)).toMatch(/^Answer in T3\. /)
  })

  it('a bare class tag names the kind of decision in plain words', () => {
    const d = decisionFor(needsOwner('answer', 'Owner-only: secret'), pres('Owner-only: secret', ['answer', 'close']), { title: 'Publish the CLI' })
    expect(d.question).toBe('Answer needed on "Publish the CLI": a credential or secret')
  })
})

describe('a needs-you question keeps its words and carries a recommendation', () => {
  it('docketship#2345 keeps a recommendation the thread wrote into its question', () => {
    const ask = 'Does the owner rotate the npm token before the next publish? Claude recommends rotating it now, because the old one printed in a CI log.'
    const d = decisionFor(needsOwner('answer', ask), pres(ask, ['answer', 'close']), { title: 'Publish 0.9 to npm' })
    expect(d.question).toBe('Do you rotate the npm token before the next publish? Claude recommends rotating it now, because the old one printed in a CI log.')
    expect(recOf(d)).toBe('Claude recommends rotating it now, because the old one printed in a CI log.')
  })

  // reqts/no-invented-pick.md: the hub invents no pick for an idle story's answer card; a thread writes one.
  it('prediction#323 with no recommendation in its text: the card carries no recommendation and no pick', () => {
    const ask = 'Will the owner click the AWS confirmation email so SES can send from the domain?'
    const d = decisionFor(needsOwner('answer', ask), pres(ask, ['answer', 'close']), { title: 'Send forecast emails through SES' })
    expect(d.question).toBe('Will you click the AWS confirmation email so SES can send from the domain?')
    expect(recOf(d)).toBe('')
    expect(d.pick).toBeUndefined()
  })
})

// reqts/no-invented-pick.md: a card carries a recommendation only with a fact behind it; the rest carry none.
describe('a needs-you card carries a recommendation only when a fact backs it', () => {
  const closingClosed = { kind: 'idle', facts: { kind: 'closing-closed', closed: [{ ref: 'o/r#847', reason: 'COMPLETED', at: '2026-10-21T18:27:49Z' }] } } as unknown as RowState
  const backed: Array<[string, RowState, Presentation]> = [
    ['stopped', needsOwner('stopped', 'marked active, no live thread'), pres('Stopped', ['start'])],
    ['closing-closed', closingClosed, pres('closing stories closed', ['close-pr', 'open-pr', 'thread-on-this'])],
  ]
  it.each(backed)('%s states its fact', (_name, state, p) => {
    expect(recOf(decisionFor(state, p))).not.toBe('')
  })

  const unbacked: Array<[string, RowState, Presentation]> = [
    ['define', needsOwner('define', 'no ## Done when section'), pres('Define', ['start-new', 'open-issue'])],
    ['repro', needsOwner('repro', 'no failing test posted yet'), pres('Repro', ['start-new', 'open-issue'])],
    ['review', needsOwner('review', 'check the dashboard copy'), pres('Review', ['answer', 'open-issue'])],
    ['done-claimed', needsOwner('done-claimed', 'thread says done'), pres('Done?', ['close', 'start-new'])],
    ['closing-closed without a rebase button', closingClosed, pres('closing stories closed', ['close-pr', 'open-pr'])],
    ['thread question', { kind: 'busy', work: { kind: 'ended', ending: { kind: 'question', text: 'Which region should the bucket live in?' } }, facts: { kind: 'ready' } } as unknown as RowState, pres('Asked', ['reply', 'settle'])],
  ]
  it.each(unbacked)('%s carries none', (_name, state, p) => {
    expect(recOf(decisionFor(state, p))).toBe('')
    expect(decisionFor(state, p).pick).toBeUndefined()
  })

  it('leaves a current brief whose Recommendation is empty empty (no card default), and leaves a written one alone', () => {
    const state = needsOwner('answer', 'Which queue should retries use?')
    const empty = decisionFor(needsOwner('review', 'check the queue'), pres('q', ['answer']), { brief: { head: null, parts: { what: 'w', why: 'y', evidence: 'e', recommendation: '', options: 'o' } } })
    expect(empty.brief?.recommendation).toBe('')
    const written = decisionFor(state, pres('q', ['answer']), { brief: { head: null, parts: { what: 'w', why: 'y', evidence: 'e', recommendation: 'Use the slow queue. It already retries.', options: 'o' } } })
    expect(written.brief?.recommendation).toBe('Use the slow queue. It already retries.')
    expect(written).not.toHaveProperty('recommendation')
  })
})

describe('docketship#3657: a red env row asks to start a Fix instead of falling to the generic card', () => {
  const envRed = { kind: 'idle', facts: { kind: 'env-red', branch: 'develop', sha: 'dcb1bf2151e8afc703aa2b1a248ab90cbdec6500' } } as unknown as RowState
  const presentation = pres('develop red at dcb1bf2', ['fix', 'thread-on-this'])

  it('names the branch and short sha in a question that asks for a decision', () => {
    const d = decisionFor(envRed, presentation)
    expect(d.question).toBe('develop is red at dcb1bf2. Start a Fix thread?')
    expect(d.why).not.toBe('This row waits on you.')
  })

  it('offers Fix as the one button and picks it', () => {
    const d = decisionFor(envRed, presentation)
    expect(d.options.map((o) => o.op)).toEqual(['fix'])
    expect(d.pick).toBe('fix')
  })

  it('recommends Fix with the fact behind it, never "this card offers no button"', () => {
    const d = decisionFor(envRed, presentation)
    expect(d.recommendation).toMatch(/^Fix\. develop fails its checks at dcb1bf2/)
    expect(d.recommendation).not.toMatch(/no button/)
  })

  it('offers no button when the Fix action is disabled', () => {
    const d = decisionFor(envRed, { ...presentation, actions: [{ op: 'fix', disabled: 'a Fix thread is running' }] } as unknown as Presentation)
    expect(d.options).toEqual([])
  })
})
