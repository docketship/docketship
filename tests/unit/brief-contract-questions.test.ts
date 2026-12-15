// docketship#3244: the contract partial and the full start brief tell the thread to write Options as AskUserQuestion's questions, and to mark Claude's pick one way.
// docketship#4271: the Options and Recommendation text moved to rules/parking-brief.md, which the contract and the Start brief point to.
import { describe, expect, it } from 'vitest'
import { contractLines } from '../../src/templates/brief-lines.js'
import { renderRule } from '../../src/templates/templates.js'

describe.each(['parking-brief'])('the %s rule', (name) => {
  const text = renderRule(name)
  it('asks for Options as the questions array, written twice', () => {
    expect(text).toContain("AskUserQuestion's `questions` array")
    expect(text).toContain('<!-- docketship:questions [...] -->')
    expect(text).toContain('a nested list under `- Options:`')
  })
  it('marks Claude\'s pick one way and opens the Recommendation with that label', () => {
    expect(text).toContain('that suffix is the only marker of Claude\'s pick')
    expect(text).toContain('opens with the label of the option marked `(Recommended)`')
  })
  // docketship#3461: an option's `op` binds it to a picker verb; the contract lists the verbs per row kind.
  it('lists the bindable verbs per row kind and says an option with no op sends its label', () => {
    expect(text).toContain('on a PR card `mark-reviewed`, `merge` or `close-pr`; on an issue card `close` or `approve`')
    expect(text).toContain('an option with no `op` (or `reply`) sends its label to the thread')
  })
  // docketship#233: a document the owner is asked to inspect becomes a link on the card only when the brief names it as a URL or a backticked path.
  it('puts the URL or repo path of an inspected document in Evidence', () => {
    expect(text).toContain('to inspect a document, file or page, Evidence includes its full `https://` URL or backticked repo path so the card links to it.')
  })
  it('limits the What sentence to 140 characters and a parked question to 100', () => {
    expect(text).toContain('one plain sentence of 140 characters or fewer')
    expect(text).toContain('one question sentence of 100 characters or fewer, with no URL, SHA, check name or code span')
  })
})

describe('a thread with no ask tool', () => {
  it('is told the questions shape without a mention of AskUserQuestion', () => {
    const parked = contractLines(true, { previewRef: '', askGateNote: '' })
    expect(parked.optionsShape).toBe('a `questions` array')
    expect(`${parked.optionsShape}${parked.liveAsk}`).not.toContain('AskUserQuestion')
    expect(contractLines(false, { previewRef: '', askGateNote: '' }).liveAsk).toContain('passes the same object to AskUserQuestion')
  })
})
