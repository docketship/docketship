// docketship#3189: a thread parks with a `## For James` block, posted as a comment that opens with `<!-- docketship:brief {"head":"<sha>"} -->`.
import { describe, expect, it } from 'vitest'
import { briefCommentText, newestBrief, parseBriefComment, parseOwnerBrief, isBriefCurrent, isBriefSuperseded, questionsCommentText, type Brief } from '../../../src/core/brief.js'

const BLOCK = `## For James

- What: Adds migration 0042, which adds a nullable \`tag\` column to \`blobs\`.
- Why James: the repo holds services/releases/migrations/** for James.
- Evidence: CI green on 6bb6a3f9; 412 passed, 0 failed.
- Recommendation: Merge. The migration has no backfill.
- Options: Merge lands the PR; Start review has a thread re-check; Close PR drops it.`

describe('parseOwnerBrief', () => {
  it('reads the five labelled parts', () => {
    const parts = parseOwnerBrief(BLOCK)
    expect(parts).toEqual({
      what: 'Adds migration 0042, which adds a nullable `tag` column to `blobs`.',
      why: 'the repo holds services/releases/migrations/** for James.',
      evidence: 'CI green on 6bb6a3f9; 412 passed, 0 failed.',
      recommendation: 'Merge. The migration has no backfill.',
      options: 'Merge lands the PR; Start review has a thread re-check; Close PR drops it.',
    })
  })

  // docketship#3293: briefs write `## For the owner` and `Why owner:`; a brief already posted on an issue keeps `## For James` and `Why James:`.
  it('reads the `Why owner` label the same as the older `Why James`', () => {
    const parts = parseOwnerBrief('## For the owner\n\n- What: w\n- Why owner: because\n- Evidence: e\n- Recommendation: r\n- Options: o')
    expect(parts).toEqual({ what: 'w', why: 'because', evidence: 'e', recommendation: 'r', options: 'o' })
  })

  it('joins a part that continues on the next lines and accepts bold labels', () => {
    const parts = parseOwnerBrief('## For James\n\n**What:** first line\nsecond line\n**Why James:** because\n**Evidence:** e\n**Recommendation:** r\n**Options:** o')
    expect(parts?.what).toBe('first line second line')
    expect(parts?.why).toBe('because')
  })

  it('returns null when What is missing', () => {
    expect(parseOwnerBrief('## For James\n\n- Why James: x')).toBeNull()
  })
})

describe('brief comment', () => {
  it('round-trips the head and the block', () => {
    const text = briefCommentText('6bb6a3f9c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6', BLOCK)
    expect(text.startsWith('<!-- docketship:brief {"head":"6bb6a3f9c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6"} -->')).toBe(true)
    expect(parseBriefComment(text)).toMatchObject({ head: '6bb6a3f9c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6', parts: { what: expect.stringContaining('migration 0042') } })
  })

  it('writes no head for an issue brief, which never goes stale', () => {
    const text = briefCommentText(null, BLOCK)
    expect(text.startsWith('<!-- docketship:brief {} -->')).toBe(true)
    expect(parseBriefComment(text)?.head).toBeNull()
  })

  it('ignores a quoted marker that does not open the comment', () => {
    expect(parseBriefComment(`> <!-- docketship:brief {} -->\n${BLOCK}`)).toBeNull()
  })

  it('takes the newest brief among the comments', () => {
    const older = briefCommentText('aaaaaaa1', BLOCK)
    const newer = briefCommentText('bbbbbbb2', BLOCK.replace('migration 0042', 'migration 0043'))
    expect(newestBrief([older, 'chatter', newer, 'more chatter'])?.head).toBe('bbbbbbb2')
  })
})

describe('isBriefCurrent', () => {
  it('holds for a null head and for a head that matches by prefix, and fails once the PR head moved', () => {
    expect(isBriefCurrent({ head: null, parts: parseOwnerBrief(BLOCK)! }, 'abc1234')).toBe(true)
    expect(isBriefCurrent({ head: '6bb6a3f9', parts: parseOwnerBrief(BLOCK)! }, '6bb6a3f9c1d2e3f4')).toBe(true)
    expect(isBriefCurrent({ head: '6bb6a3f9', parts: parseOwnerBrief(BLOCK)! }, 'ffffffff0000')).toBe(false)
  })
})

// docketship#3244: the brief's Options in AskUserQuestion's `questions` shape, as a `<!-- docketship:questions [...] -->` comment inside the brief comment.
const QUESTIONS = [
  { question: 'Merge PR 91 now?', header: 'Merge', multiSelect: false, options: [{ label: 'Merge now (Recommended)', description: 'The PR squashes into develop.' }, { label: 'Start review', description: 'A thread re-checks the diff.' }] },
]
const withQuestions = (questions: unknown): string => `<!-- docketship:brief {} -->\n${BLOCK}\n<!-- docketship:questions ${JSON.stringify(questions)} -->`

describe('docketship:questions comment', () => {
  it('returns the questions from a brief that carries a valid comment, and keeps the five parts', () => {
    const brief = parseBriefComment(withQuestions(QUESTIONS))
    expect(brief?.questions).toEqual(QUESTIONS)
    expect(brief?.parts.options).toBe('Merge lands the PR; Start review has a thread re-check; Close PR drops it.')
  })

  it('reads a comment whose JSON spans several lines', () => {
    const text = `<!-- docketship:brief {} -->\n${BLOCK}\n<!-- docketship:questions\n${JSON.stringify(QUESTIONS, null, 2)}\n-->`
    expect(parseBriefComment(text)?.questions).toEqual(QUESTIONS)
  })

  it.each([
    ['a header over 12 characters', [{ ...QUESTIONS[0], header: 'Thirteen char' }]],
    ['one option', [{ ...QUESTIONS[0], options: [QUESTIONS[0]!.options[0]] }]],
    ['five options', [{ ...QUESTIONS[0], options: Array.from({ length: 5 }, (_, i) => ({ label: `L${i}`, description: 'd' })) }]],
    ['five questions', Array.from({ length: 5 }, () => QUESTIONS[0])],
    ['no multiSelect', [{ question: 'q?', header: 'h', options: QUESTIONS[0]!.options }]],
  ])('drops a comment with %s and keeps the prose Options', (_name, bad) => {
    const brief = parseBriefComment(withQuestions(bad))
    expect(brief).not.toBeNull()
    expect(brief).not.toHaveProperty('questions')
    expect(brief?.parts.options).toBe('Merge lands the PR; Start review has a thread re-check; Close PR drops it.')
  })

  it('drops a comment that is not JSON', () => {
    const brief = parseBriefComment(`<!-- docketship:brief {} -->\n${BLOCK}\n<!-- docketship:questions [not json -->`)
    expect(brief).not.toHaveProperty('questions')
    expect(brief?.parts.what).toContain('migration 0042')
  })

  it('does not let the comment leak into the last part', () => {
    expect(parseOwnerBrief(`${BLOCK}\n<!-- docketship:questions ${JSON.stringify(QUESTIONS)} -->`)?.options).toBe('Merge lands the PR; Start review has a thread re-check; Close PR drops it.')
  })

  it('round-trips through questionsCommentText, escaping a closing comment marker in a label', () => {
    const tricky = [{ ...QUESTIONS[0]!, options: [{ label: 'A --> B (Recommended)', description: 'd' }, { label: 'C', description: 'd' }] }]
    const text = `<!-- docketship:brief {} -->\n${BLOCK}\n${questionsCommentText(tricky)}`
    expect(parseBriefComment(text)?.questions).toEqual(tricky)
  })
})

// docketship#284: an owner answer expires a brief unless a thread ran again after it and still asks for the brief; an ask that names the brief comment, or the words of the brief's owner run, still asks for it.
describe('isBriefSuperseded: a re-ask after the owner answered (docketship#284)', () => {
  const WRITTEN = '2026-12-01T10:00:00Z'
  const ANSWERED = '2026-12-01T12:00:00Z'
  const RAN = '2026-12-01T14:00:00Z'
  const brief = (over: Partial<Brief> = {}): Brief => ({ head: null, at: WRITTEN, parts: parseOwnerBrief(BLOCK)!, ...over })
  const migrate = { commands: [], steps: ['Open the bastion tunnel to widgets-db', 'Run the migrate script against staging'], where: null, when: null, changes: null, pasteBack: null }

  it('expires a brief the owner answered when no thread ran after the answer', () => {
    expect(isBriefSuperseded(brief(), { ownerAnsweredAt: ANSWERED })).toBe(true)
  })

  it('keeps a brief the owner answered when a thread ran after the answer and its ask names the brief comment', () => {
    expect(isBriefSuperseded(brief(), { ownerAnsweredAt: ANSWERED, endingRunAt: RAN }, 'Post the brief comment with the migration plan for review')).toBe(false)
  })

  it('keeps a brief the owner answered when the later ask repeats the brief, in the brief words', () => {
    expect(isBriefSuperseded(brief(), { ownerAnsweredAt: ANSWERED, endingRunAt: RAN }, 'Merge migration 0042 which adds the nullable tag column to blobs')).toBe(false)
  })

  it('expires a brief the owner answered when the later run asks for something else', () => {
    expect(isBriefSuperseded(brief(), { ownerAnsweredAt: ANSWERED, endingRunAt: RAN }, 'Choose the retention window for the audit export')).toBe(true)
  })

  it('expires a brief the owner answered when the run ended before the answer', () => {
    expect(isBriefSuperseded(brief(), { ownerAnsweredAt: ANSWERED, endingRunAt: '2026-12-01T11:00:00Z' }, 'Post the brief comment with the migration plan for review')).toBe(true)
  })

  it('reads an ask that names the `## For the owner` block as asking for the brief', () => {
    expect(isBriefSuperseded(brief(), { endingRunAt: RAN }, 'Add a ## For the owner block before you stop')).toBe(false)
  })

  it('reads the words of the brief owner run as part of the brief', () => {
    const ask = 'Open the bastion tunnel and run the migrate script against staging'
    expect(isBriefSuperseded(brief(), { endingRunAt: RAN }, ask)).toBe(true)
    expect(isBriefSuperseded(brief({ ownerRun: migrate }), { endingRunAt: RAN }, ask)).toBe(false)
  })
})
