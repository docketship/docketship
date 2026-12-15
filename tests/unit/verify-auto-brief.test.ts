import { describe, expect, it } from 'vitest'
import { verifyMessage } from '../../src/templates/briefs.js'
import { issueOption } from '../helpers/start-fixtures.js'
import { classifyEnding } from '../../src/core/work.js'
import { reportsPassedVerification } from '../../src/core/epic-verified.js'
import { message, run, thread } from '../helpers/runtime-fixtures.js'

// docketship#2854: the autostart verify thread files a story for each gap it finds, and ends WAITING ON #children when it did.

const epic = { ...issueOption, rung: 'epic', status: 'verify' } as const
const text = verifyMessage(epic, [], [], { autostart: true })
const PASSED_LINE = 'WAITING ON OWNER: epic verification passed (accept each remaining owner check to close the epic)'

describe('autostart verify brief (docketship#2854)', () => {
  it('tells the thread to file one story under the epic for each Done-when item with a gap', () => {
    expect(text).toContain('For each Done-when item that has a gap, file one story under the epic')
    expect(text).toContain('a sub-issue of the epic')
    expect(text).toContain('## Done when')
    expect(text).toContain('## Won\'t')
  })

  it('still forbids closing the epic, running epic-verify, approving stories and changing the epic labels', () => {
    expect(text).toContain('Do not close the epic, invoke epic-verify, apply `approved` or `agent-ready`, or change the epic\'s labels')
    expect(text).not.toContain('file or create stories')
  })

  it('ends WAITING ON #children when the thread filed stories, and on the verification-passed line when every item holds', () => {
    expect(text).toContain('If you filed stories, end with `WAITING ON #children`')
    expect(text).toContain(`If every item holds and you filed no story, end with \`${PASSED_LINE}\``)
    expect(text).toContain('docketship closes the epic on that line')
  })

  // docketship#4857: the hub closes the epic on this line, so the bridge must read the brief's own words as a passed verification.
  it('writes a pass line the hub reads as a passed verification, within the owner-question limits', () => {
    const ending = classifyEnding(thread({ messages: [message('m1', `Every item holds.\n${PASSED_LINE}`)] }), run('completed'), { nudgeCapReached: false })
    expect(ending).toMatchObject({ kind: 'waiting-on', wait: { kind: 'james' } })
    if (ending.kind !== 'waiting-on') return
    expect(ending.limit).toBeUndefined()
    expect(reportsPassedVerification(ending.text)).toBe(true)
  })

  // docketship#233: a verify thread cannot check an `owner:` item itself, so the pass line counts it as holding and the card offers Accept; the thread links the document the item names.
  it('counts an unaccepted owner item as holding for the pass line, and links the document it names', () => {
    expect(text).toContain('can confirm and that no one has accepted yet counts as holding for that line, because the card offers Accept for it.')
    expect(text).toContain('When an `owner:` item or your question asks')
    expect(text).toContain('to read, walk or inspect a document, file or page, write its repo path in backticks (for example `docs/tutorial.md`) or its full `https://` URL in the final message, so the card links to it.')
  })

  it('keeps the card for an item no story can fix, which ends on another owner line', () => {
    expect(text).toContain('no story can fix')
    expect(reportsPassedVerification('record the sign-off on #10')).toBe(false)
  })
})
