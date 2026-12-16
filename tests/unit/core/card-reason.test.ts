// docketship#200: Claude Haiku writes the reason and After this of a card whose recommendation the hub drafted. The request builder and the reply reader are pure.
import { describe, expect, it } from 'vitest'
import { reasonRequest, readReason, secondPerson, withCardReason, REASON_MODEL } from '../../../src/core/card-reason.js'
import type { Decision, RecommendationRead } from '../../../src/core/model.js'

const read = (): RecommendationRead => ({
  question: 'Merge PR #40?',
  why: 'The PR touches a hold path.',
  options: [
    { op: 'merge', label: 'Merge', outcome: 'Merge the PR now.' },
    { op: 'settle', label: 'Settle', outcome: 'Mark the thread settled.' },
  ],
  thread: 'All 20 required checks pass.',
  prBody: 'Adds the token gate. With the token unset the pipeline behaves as today.',
  insight: { changes: [], after: [], reason: 'r', diff: { files: 3, added: 80, removed: 2 } },
})
const message = (text: string, stop_reason = 'end_turn') => ({ stop_reason, content: [{ type: 'text', text }] })

describe('reasonRequest', () => {
  it('asks claude-haiku-5-5 for a JSON schema reply at low effort and sets nothing else a Haiku call forbids', () => {
    const req = reasonRequest(read(), read().options[0]!)
    expect(req.model).toBe('claude-haiku-5-5')
    expect(REASON_MODEL).toBe('claude-haiku-5-5')
    expect(req.max_tokens).toBe(1024)
    expect(req.output_config.effort).toBe('low')
    expect(req.output_config.format).toEqual({
      type: 'json_schema',
      schema: { type: 'object', properties: { reason: { type: 'string' }, after: { type: 'string' } }, required: ['reason', 'after'], additionalProperties: false },
    })
    for (const forbidden of ['temperature', 'top_p', 'thinking', 'budget_tokens']) expect(req).not.toHaveProperty(forbidden)
  })

  it('puts the question, why, the picked label and outcome, the thread, the PR body and the diff stat in the user message', () => {
    const req = reasonRequest(read(), read().options[0]!)
    expect(req.messages).toHaveLength(1)
    expect(req.messages[0]!.role).toBe('user')
    const text = req.messages[0]!.content
    for (const part of ['Merge PR #40?', 'The PR touches a hold path.', 'Merge', 'Merge the PR now.', 'All 20 required checks pass.', 'Adds the token gate.', '3 files, +80 −2']) expect(text).toContain(part)
    expect(req.system).toMatch(/em-dash/i)
  })

  it('names the branch the PR merges into, so After this names the right branch', () => {
    const req = reasonRequest({ ...read(), base: 'develop' }, read().options[0]!)
    expect(req.messages[0]!.content).toContain('The pull request merges into the develop branch.')
    expect(reasonRequest(read(), read().options[0]!).messages[0]!.content).not.toMatch(/merges into/)
  })

  it('tells Haiku to address the owner as you and never by name', () => {
    expect(reasonRequest(read(), read().options[0]!).system).toMatch(/Address the owner as "you"/)
  })

  it('cuts a long thread message and PR body', () => {
    const long = { ...read(), thread: 'x'.repeat(9000), prBody: 'y'.repeat(9000) }
    expect(reasonRequest(long, long.options[0]!).messages[0]!.content.length).toBeLessThan(9000)
  })
})

describe('readReason', () => {
  it('reads both fields from the JSON text block', () => {
    expect(readReason(message('{"reason":"All 20 checks pass.","after":"The PR merges."}'))).toEqual({ reason: 'All 20 checks pass.', after: 'The PR merges.' })
  })
  it('throws on a refusal, a cut-off reply, no text block, bad JSON or an empty field', () => {
    expect(() => readReason(message('{"reason":"a","after":"b"}', 'refusal'))).toThrow(/refusal/)
    expect(() => readReason(message('{"reason":"a","after":"b"}', 'max_tokens'))).toThrow(/max_tokens/)
    expect(() => readReason({ stop_reason: 'end_turn', content: [] })).toThrow(/text/)
    expect(() => readReason(message('nope'))).toThrow()
    expect(() => readReason(message('{"reason":"  ","after":"b"}'))).toThrow(/reason/)
    expect(() => readReason(message('{"reason":"a"}'))).toThrow(/after/)
  })
})

describe('withCardReason', () => {
  it('keeps at most two sentences of the reason and one of after', () => {
    const r = read()
    const d = withCardReason({ question: 'q', why: 'w', options: [], recommendationDrafted: true } as unknown as Decision, r, 'merge', { reason: 'PR #3357 passes checks. No hold blocks it. A third sentence runs on.', after: 'The PR lands on develop. Then more.' })
    expect(d.recommendation).toBe('Merge. PR #3357 passes checks. No hold blocks it.')
    expect(d.after).toBe('The PR lands on develop.')
  })

  const d = (): Decision => ({ question: 'q', why: 'w', options: read().options, recommendation: 'Merge. TypeSafe picked this.', recommendationDrafted: 'drafted from the thread and PR', after: 'TypeSafe sentence.' }) as Decision
  it('sets recommendation to the picked label and Haiku reason, and after to Haiku sentence, keeping the drafted label', () => {
    const out = withCardReason(d(), read(), 'merge', { reason: 'All 20 checks pass.', after: 'The PR merges.' })
    expect(out.recommendation).toBe('Merge. All 20 checks pass.')
    expect(out.after).toBe('The PR merges.')
    expect(out.recommendationDrafted).toBe('drafted from the thread and PR')
  })
  it('leaves the card as it was with no reason, no pick or a pick outside the options', () => {
    expect(withCardReason(d(), read(), 'merge', undefined)).toEqual(d())
    expect(withCardReason(d(), read(), undefined, { reason: 'a', after: 'b' })).toEqual(d())
    expect(withCardReason(d(), read(), 'nope', { reason: 'a', after: 'b' })).toEqual(d())
  })
})

describe('secondPerson', () => {
  const owner = { login: 'danaokafor', name: 'Dana Okafor' }

  it('writes the full name, the first name and the login as "you", and changes no verb', () => {
    expect(secondPerson('The story is parked waiting on Dana Okafor.', owner)).toBe('The story is parked waiting on you.')
    expect(secondPerson('Only Dana can send that request, and @danaokafor is the only reviewer.', owner)).toBe('Only you can send that request, and you is the only reviewer.')
    expect(secondPerson('Dana has not issued the invite.', owner)).toBe('You has not issued the invite.')
  })

  it('writes a possessive as your', () => {
    expect(secondPerson("The merge waits for Dana's approval.", owner)).toBe('The merge waits for your approval.')
    expect(secondPerson("Where: Dana's machine. Dana Okafor's laptop is the other.", owner)).toBe('Where: your machine. Your laptop is the other.')
  })

  it('leaves a second-person text as it was', () => {
    const text = 'You merge the PR once the checks pass. Your review has no open items. You have the diff, and you are done.'
    expect(secondPerson(text, owner)).toBe(text)
  })

  it('leaves a name that is part of a longer word, and text with no owner, as it was', () => {
    expect(secondPerson('Danaher wrote the test.', owner)).toBe('Danaher wrote the test.')
    expect(secondPerson('All 20 checks pass.', owner)).toBe('All 20 checks pass.')
    expect(secondPerson('The owner merges it.', { login: 'owner', name: 'the owner' })).toBe('The owner merges it.')
  })
})


describe('owner name', () => {
  const owner = { login: 'danaokafor', name: 'Dana Okafor' }

  it('sends Haiku the thread text with the owner named as you', () => {
    const named = { ...read(), thread: 'Only Dana can send that request.', why: 'Dana Okafor owns the merge.' }
    const text = reasonRequest(named, named.options[0]!, owner).messages[0]!.content
    expect(text).not.toMatch(/Dana/)
    expect(text).toContain('Only you can send that request.')
  })

  it('reads a reply that names the owner as you', () => {
    expect(readReason(message('{"reason":"Only Dana can send that request.","after":"You merge the PR."}'), owner)).toEqual({ reason: 'Only you can send that request.', after: 'You merge the PR.' })
  })
})
