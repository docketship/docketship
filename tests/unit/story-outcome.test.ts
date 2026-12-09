// docketship#4079 (reqts/lessons.md § Closed-story compaction): a closed story's `## Guesses` and `## Parked` fold into one `## Outcome` line. The fold edits a body destructively, so these tests fix
// what it keeps: every answer-pass marker, each unanswered parked bullet, the `Epic:` and `blocked by:` lines threads leave under a log section, and every review item the body yields.
import { describe, expect, it } from 'vitest'
import { compactBody, hasLogSection } from '../../src/core/story-outcome.ts'
import { answerDone, appendGuess } from '../../src/core/answer-pass.ts'
import { parkedBullets } from '../../src/core/parked-bullets.js'
import { normalizeIssueBody } from '../../src/core/issue-body.js'
import { ownerDoneWhenItems, stripAcceptedMarkerLines } from '../../src/core/review-items.js'

const body = (...parts: string[]): string => `${parts.join('\n\n')}\n`
const folded = (text: string, pr: number | null = null): string => {
  const result = compactBody(text, { pr })
  if (result.kind !== 'folded') throw new Error(`expected a fold, got ${result.kind}`)
  return result.body
}

const INTRO = 'A closed story stops carrying logs.'
const DONE = '## Done when\n\n- [x] `test:` it folds.'
/** A Done-when whose checkbox bullets carry no backticked tag, so no tag span opens a line and a prose `owner:` span reads as an item. */
const BARE_DONE = '## Done when\n\n- [ ] test: it folds.'
const WONT = "## Won't\n\n- touching an open story."
const GUESSES = '## Guesses\n\n- Took the narrow reading.\n  - Rejected: the wide one.\n- Named the file `a.ts`.\n- Kept the old flag.'
const ANSWERED = '## Parked\n\n- Which of the two flags stays?\n  - Answer (owner, 2026-11-02): the old one.'

describe('compactBody (docketship#4079)', () => {
  it('replaces 3 guesses and 1 answered parked bullet with one Outcome line that names the merged PR', () => {
    expect(folded(body(INTRO, DONE, WONT, GUESSES, ANSWERED), 12)).toBe(body(INTRO, DONE, WONT, '## Outcome\n\nPR #12 merged; 3 guesses, 1 parked, all answered'))
  })

  it('names no PR when none merged, and writes singular counts', () => {
    expect(folded(body(INTRO, '## Guesses\n- One call.'))).toBe(body(INTRO, '## Outcome\n\n1 guess, 0 parked'))
  })

  it('keeps every answer-pass marker on the Outcome line, and answerDone stays true for each', () => {
    let text = body(INTRO, DONE)
    const asks = [
      { threadId: 't-1', askedAt: '2026-11-01T10:00:00Z', question: 'A?' },
      // An unbalanced backtick in the question must not hide the marker that follows it.
      { threadId: 't-2', askedAt: '2026-11-01T11:00:00Z', question: 'Keep `x?' },
    ]
    for (const ask of asks) text = appendGuess(text, { ...ask, answer: 'yes', rejected: 'no' })
    const out = folded(text)
    expect(out).not.toContain('## Guesses')
    for (const ask of asks) expect(answerDone(out, ask.threadId, ask.askedAt)).toBe(true)
    expect(out.split('\n').find((line) => line.startsWith('2 guesses'))).toContain('<!-- answer-pass t-1 2026-11-01T10:00:00Z --> <!-- answer-pass t-2 2026-11-01T11:00:00Z -->')
  })

  it('carries another HTML comment out of a removed entry, and leaves one quoted in code behind', () => {
    const out = folded(body('## Guesses\n- Wrote the note. <!-- conductor: kept -->\n- Quoted `<!-- docketship:status {} -->` in a guess.'))
    expect(out).toContain('<!-- conductor: kept -->')
    expect(out).not.toContain('docketship:status')
  })

  it('keeps an unanswered parked bullet, with its nested lines and its Run block, under ## Parked', () => {
    const open = '- Owner-only: spend\n  - Pay for the second seat?\n```bash\ncd ~\n```'
    const out = folded(body(INTRO, GUESSES, `${ANSWERED}\n${open}`), 7)
    expect(out).toContain(`## Parked\n\n${open}\n`)
    expect(out).not.toContain('Which of the two flags stays?')
    expect(out).toContain('PR #7 merged; 3 guesses, 2 parked, 1 still open')
    expect(parkedBullets(out)).toEqual([{ text: 'Pay for the second seat?', answered: false }])
  })

  it('writes nothing for a Parked section that holds only unanswered bullets and no Guesses', () => {
    expect(compactBody(body(INTRO, '## Parked\n\n- Pay for the second seat?'), { pr: 3 })).toEqual({ kind: 'nothing' })
  })

  it('drops a Parked section that says nothing is parked, and counts no question', () => {
    expect(folded(body(INTRO, '## Parked\n\n- None.'))).toBe(body(INTRO, '## Outcome\n\n0 guesses, 0 parked'))
    expect(folded(body(INTRO, '## Parked\n\nNone open.'))).toBe(body(INTRO, '## Outcome\n\n0 guesses, 0 parked'))
  })

  it('is stable: folding its own output changes nothing', () => {
    const once = folded(body(INTRO, DONE, GUESSES, `${ANSWERED}\n- Still open?`), 9)
    expect(compactBody(once, { pr: 9 })).toEqual({ kind: 'nothing' })
  })

  it('adds a reopened story’s new entries to the line it wrote before, counting an open bullet once', () => {
    const first = folded(body(INTRO, GUESSES, '## Parked\n\n- Still open?'), 9)
    expect(first).toContain('PR #9 merged; 3 guesses, 1 parked, 1 still open')
    const reopened = appendGuess(first.replace('- Still open?', '- Still open?\n  - Answer: no.'), { threadId: 't-9', askedAt: '2026-11-03T00:00:00Z', question: 'Q?', answer: 'a', rejected: 'r' })
    const second = folded(reopened, null)
    expect(second).toContain('PR #9 merged; 4 guesses, 1 parked, all answered <!-- answer-pass t-9 2026-11-03T00:00:00Z -->')
    expect(second.match(/^## Outcome$/gm)).toHaveLength(1)
    expect(second).not.toContain('## Parked')
  })

  it('appends its line to an Outcome section a person wrote, without editing their text', () => {
    const out = folded(body('## Outcome\n\nShipped behind a flag.', '## Guesses\n- One.'))
    expect(out).toBe(body('## Outcome\n\nShipped behind a flag.\n\n1 guess, 0 parked'))
  })

  it('keeps the Epic, blocked-by and after lines a thread left under a log section', () => {
    const trailers = 'blocked by: The curator story\n\nafter: acme/app#4\n\nEpic: acme/app#1'
    expect(folded(body(INTRO, `${GUESSES}\n\n${trailers}`))).toBe(body(INTRO, '## Outcome\n\n3 guesses, 0 parked', trailers))
  })

  // The next three shapes were found by replaying the fold over real closed bodies: story text that sits under a log heading.
  it('keeps everything after a --- rule under a log section: that is story text, not a decision', () => {
    const rest = '---\nSUPPLEMENTAL INFO FOR AI\n\nFiles: `infra/index.ts`.\n\n- Parent story: #462.'
    expect(folded(body(INTRO, `${ANSWERED}\n\n${rest}`))).toBe(body(INTRO, '## Outcome\n\n0 guesses, 1 parked, all answered', rest))
  })

  it.each([
    ["**Won't:** loosen the check.\nIts script already skips a docs-only diff."],
    ['Spec: `reqts/a.md`, story 5. Epic: #2005.'],
    ['Follow-up of #2355. Epic: acme/app#865'],
    ['Order: blocked by #1930.'],
    ['Refs #818.'],
  ])('keeps the reference paragraph %j, with its wrapped lines', (kept) => {
    expect(folded(body(INTRO, `## Guesses\n\n- One.\n\n${kept}`))).toBe(body(INTRO, '## Outcome\n\n1 guess, 0 parked', kept))
  })

  it('keeps a comment that sits on its own line where a line-anchored reader finds it', () => {
    const marker = '<!-- conductor: {"status":"done"} -->'
    expect(folded(body(INTRO, `## Guesses\n\n- One.\n\n${marker}`))).toBe(body(INTRO, '## Outcome\n\n1 guess, 0 parked', marker))
  })

  it('folds a heading with a note in parentheses, a numbered list, a table and prose under it', () => {
    const text = body(INTRO, '## Guesses (added by the build)\n\n1. First.\n2. Second.\n\nOpen risks: none.\n\n| a | b |\n| - | - |', "## Won't\n\n- no.")
    expect(folded(text)).toBe(body(INTRO, '## Outcome\n\n2 guesses, 0 parked', "## Won't\n\n- no."))
  })

  it('leaves a heading inside a code fence alone', () => {
    const fenced = body(INTRO, '```md\n## Guesses\n- quoted from the brief\n## Parked\n```')
    expect(compactBody(fenced, { pr: 1 })).toEqual({ kind: 'nothing' })
    expect(hasLogSection(fenced)).toBe(false)
  })

  it('leaves every other section byte-identical, review items and accepted markers included', () => {
    const review = '## Done when\n\n- [x] `owner:` the page reads well.\n- [x] `test:` it folds.'
    const marker = '<!-- conductor-review-item:0123456789ab accepted -->'
    const text = body(INTRO, review, WONT, `${GUESSES}\n\n${marker}`, '## Handoff\n\n-   odd   spacing stays  \n\n\n\ntwo blank lines too')
    const out = folded(text)
    expect(out).toContain(`${review}\n\n${WONT}\n\n## Outcome\n`)
    expect(out).toContain(`\n${marker}\n`)
    expect(out.endsWith('## Handoff\n\n-   odd   spacing stays  \n\n\n\ntwo blank lines too\n')).toBe(true)
    const items = (value: string) => ownerDoneWhenItems(normalizeIssueBody(stripAcceptedMarkerLines(value)))
    expect(items(out)).toEqual(items(text))
    expect(items(out)).toHaveLength(1)
  })

  it('#4337: folds a body whose last Done-when item is owner: and is followed by Guesses', () => {
    const text = body(INTRO, '## Done when\n\n- [x] `owner:` the page reads well.', GUESSES)
    const out = folded(text)
    expect(out).toContain('## Outcome')
    const items = (value: string) => ownerDoneWhenItems(normalizeIssueBody(stripAcceptedMarkerLines(value))).map((item) => item.text)
    expect(items(out)).toEqual(items(text))
  })

  it('#4337: folds a body whose only review item is prose inside the Guesses section it removes', () => {
    const text = body(INTRO, BARE_DONE, '## Guesses\n\n- Rewrote item 5 (`owner:` check of the drop) as a `test:` item.')
    expect(folded(text)).toBe(body(INTRO, BARE_DONE, '## Outcome\n\n1 guess, 0 parked'))
  })

  it('#4337: holds a body whose kept line carries a review item that the removed text after it cut short', () => {
    const text = body(INTRO, BARE_DONE, '## Guesses\n\n- one\n\nSpec: `owner:` look at it\n\n- two')
    expect(compactBody(text, { pr: 1 })).toEqual({ kind: 'held', reason: 'review-items' })
  })

  it('keeps CRLF line endings', () => {
    const out = folded(body(INTRO, GUESSES).replaceAll('\n', '\r\n'))
    expect(out).toBe(body(INTRO, '## Outcome\n\n3 guesses, 0 parked').replaceAll('\n', '\r\n'))
  })

  it.each([
    ['## Guesses\n- a', true],
    ['## Parked (2026-11-02)\n- a', true],
    ['## Outcome\n\n1 guess, 0 parked', false],
    ['The text names `## Guesses` inline.', false],
  ])('hasLogSection(%j) is %s', (text, expected) => {
    expect(hasLogSection(text)).toBe(expected)
  })
})
