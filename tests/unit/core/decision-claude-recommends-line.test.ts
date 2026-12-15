// docketship#199: a thread writes one `Claude recommends: <action>. <reason>` line; the hub shows it as the card's recommendation with no drafted label and no model read.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import { claudeRecommendsLine } from '../../../src/core/recommendation-line.js'
import { OWNER_WAIT, type Presentation, type RowState } from '../../../src/core/model.js'

const pres = (label: string, ops: string[]): Presentation => ({ section: 'needs-you', label, actions: ops.map((op) => ({ op })) } as unknown as Presentation)
const ASK = 'Will the owner run pulumi up for dev so Claude can finish the digest promotion?'
const REC = 'Run pulumi up for dev now. The digest promotion waits on it and nothing else blocks it.'
const LINE = `Claude recommends: ${REC}`

const waiting = (ending: Record<string, unknown>): RowState =>
  ({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'waiting-on', pr: null, wait: { kind: OWNER_WAIT }, text: ASK, ...ending } }, facts: { kind: 'ready' } }) as unknown as RowState
const questionEnding = (text: string): RowState =>
  ({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'question', text } }, facts: { kind: 'ready' } }) as unknown as RowState
const parkedIdle = (detail: string): RowState => ({ kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail } }) as unknown as RowState

describe('claudeRecommendsLine', () => {
  it('takes the rest of the line, trimmed, from any line of the text', () => {
    expect(claudeRecommendsLine(`Some context.\n  ${LINE}  \nWAITING ON OWNER: ${ASK}`)).toBe(REC)
  })
  it('reads the marker in any case (docketship#224)', () => {
    expect(claudeRecommendsLine('claude recommends: Do it. Because.')).toBe('Do it. Because.')
    expect(claudeRecommendsLine('CLAUDE RECOMMENDS: Do it. Because.')).toBe('Do it. Because.')
  })
  it('ignores an empty line', () => {
    expect(claudeRecommendsLine('Claude recommends:   ')).toBeNull()
    expect(claudeRecommendsLine('Claude recommends:   \n\n')).toBeNull()
  })
  // docketship#210: `approve-issue.md` writes the heading alone, with the recommendation as the paragraph under it.
  it('reads the paragraph under a heading with nothing after the colon', () => {
    expect(claudeRecommendsLine('Claude recommends:   \nmore')).toBe('more')
  })
  it('returns null when the text has no such line', () => {
    expect(claudeRecommendsLine('Claude recommends doing it. Reason.')).toBeNull()
  })
})

describe('a card whose thread wrote a Claude recommends line', () => {
  it('shows the line from a WAITING ON OWNER ending body, with no drafted label and no model read', () => {
    const d = decisionFor(waiting({ context: 'The digest is ready.', recommendation: REC, claudeLine: true }), pres(ASK, ['reply', 'settle']), { title: 't' })
    expect(d.recommendation).toBe(REC)
    expect(d.recommendationDrafted).toBeUndefined()
    expect(d.recommendationRead?.options ?? []).toEqual([])
  })

  it('shows the line from the wait text itself', () => {
    const d = decisionFor(waiting({ text: `${ASK}\n${LINE}` }), pres(ASK, ['reply', 'settle']), { title: 't' })
    expect(d.recommendation).toBe(REC)
    expect(d.recommendationRead?.options ?? []).toEqual([])
  })

  it('shows the line from a thread question ending', () => {
    const d = decisionFor(questionEnding(`${ASK}\n${LINE}`), pres(ASK, ['reply', 'settle']), { title: 't' })
    expect(d.recommendation).toBe(REC)
    expect(d.recommendationDrafted).toBeUndefined()
    expect(d.recommendationRead?.options ?? []).toEqual([])
  })

  it('shows the line from a parked bullet', () => {
    const d = decisionFor(parkedIdle(`${ASK}\n${LINE}`), pres(ASK, ['answer', 'close']), { title: 't' })
    expect(d.recommendation).toBe(REC)
    expect(d.recommendationDrafted).toBeUndefined()
    expect(d.recommendationRead?.options ?? []).toEqual([])
  })

  it('lets a current brief recommendation win', () => {
    const brief = { head: null, parts: { what: 'w', why: 'y', evidence: 'e', recommendation: 'Wait. The review is Friday.', options: 'o' } }
    const d = decisionFor(parkedIdle(`${ASK}\n${LINE}`), pres(ASK, ['answer']), { brief })
    expect(d.brief?.recommendation).toBe('Wait. The review is Friday.')
    expect(d.recommendationRead?.options ?? []).toEqual([])
  })

  it('still gets a model read when the text has no such line', () => {
    const d = decisionFor(parkedIdle(ASK), pres(ASK, ['answer', 'close']), { title: 't' })
    expect(d.recommendation).toBeUndefined()
    expect(d.recommendationRead).toBeDefined()
  })
})
