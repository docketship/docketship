// docketship#3244: the backfill turns a brief's prose Options into AskUserQuestion's questions, with the layouts the needs page reads.
import { describe, expect, it } from 'vitest'
import { backfillBody } from '../../../src/core/brief-options.js'
import { parseBriefComment, questionsCommentText } from '../../../src/core/brief.js'

const comment = (options: string, over: { what?: string; recommendation?: string } = {}): string =>
  `<!-- docketship:brief {} -->\n## For James\n\n- What: ${over.what ?? 'Should the PR merge now?'}\n- Why James: held.\n- Evidence: CI green.\n- Recommendation: ${over.recommendation ?? 'Merge. CI is green.'}\n- Options: ${options}`

const converted = (text: string) => {
  const r = backfillBody(text)
  if (r.kind !== 'convert') throw new Error(`expected convert, got ${r.kind}`)
  return parseBriefComment(r.body)
}

describe('backfillBody', () => {
  it('converts a dash list into one question, with the (Recommended) option first', () => {
    const brief = converted(comment('- Merge: James presses Merge. - Start review: a thread re-checks. - Close PR: the PR drops.'))
    expect(brief?.questions).toEqual([
      {
        question: 'Should the PR merge now?',
        header: 'Decision',
        multiSelect: false,
        options: [
          { label: 'Merge (Recommended)', description: 'James presses Merge.' },
          { label: 'Start review', description: 'A thread re-checks.' },
          { label: 'Close PR', description: 'The PR drops.' },
        ],
      },
    ])
  })

  it('keeps the prose Options and appends one questions comment after the brief', () => {
    const text = comment('- Merge: James presses Merge. - Close PR: the PR drops.')
    const r = backfillBody(text)
    expect(r.kind === 'convert' && r.body.startsWith(text)).toBe(true)
    expect(parseBriefComment(r.kind === 'convert' ? r.body : '')?.parts.options).toContain('Merge: James presses Merge.')
  })

  it('takes a marked "(Recommended)" label over the Recommendation lead, and strips the marker from the text', () => {
    const brief = converted(comment('- Merge: lands it. - Wait (Recommended): holds it.', { recommendation: 'Merge. Green.' }))
    expect(brief?.questions?.[0]?.options.map((o) => o.label)).toEqual(['Wait (Recommended)', 'Merge'])
  })

  it('converts numbered questions into one question each, with a header cut to 12 characters', () => {
    const brief = converted(comment('1. Dev database detach. Approve: Claude runs pulumi up. Decline: the delete stays. 2. Merge order. Approve: story 1371 merges it. Decline: this story stays blocked.', { recommendation: 'Approve both.' }))
    const qs = brief?.questions ?? []
    expect(qs.map((q) => q.header)).toEqual(['Dev database', 'Merge order'])
    expect(qs.map((q) => q.options.map((o) => o.label))).toEqual([['Approve (Recommended)', 'Decline'], ['Approve', 'Decline']])
    expect(qs.every((q) => q.header.length <= 12 && q.question.length <= 100)).toBe(true)
  })

  it('uses a generic question when What is not a short question without links', () => {
    const brief = converted(comment('- Merge: lands it. - Wait: holds it.', { what: 'Merge `PR 91` at 6bb6a3f9, which touches infra.' }))
    expect(brief?.questions?.[0]?.question).toBe('Which option should Claude take?')
  })

  it('leaves a brief that already has a valid questions comment alone', () => {
    const q = [{ question: 'Merge?', header: 'Merge', multiSelect: false, options: [{ label: 'Merge (Recommended)', description: 'd' }, { label: 'Wait', description: 'd' }] }]
    expect(backfillBody(`${comment('- Merge: d. - Wait: d.')}\n${questionsCommentText(q)}`).kind).toBe('has')
  })

  it('reports an invalid questions comment as remaining and does not add a second one', () => {
    const r = backfillBody(`${comment('- Merge: d. - Wait: d.')}\n<!-- docketship:questions [{"question":"q"}] -->`)
    expect(r.kind).toBe('remaining')
  })

  it.each([
    ['one choice', '- Merge: lands it.'],
    ['five choices', '- A: a. - B: b. - C: c. - D: d. - E: e.'],
    ['prose with no layout', 'Merge it or close it, whichever James prefers.'],
    ['a choice with no outcome', '- Merge - Wait'],
  ])('reports %s as remaining', (_name, options) => {
    expect(backfillBody(comment(options)).kind).toBe('remaining')
  })
})
