// docketship#200: the hub asks Claude Haiku once per distinct read whose option TypeSafe picked, keeps the reason and After this sentence, and calls onChange.
// No pick, a failed call or a refusal keeps TypeSafe's wording; the failure logs one warning for the read; a failed read is tried again after ten minutes.
import { describe, expect, it } from 'vitest'
import { createCardReason } from '../../../packages/hub/src/card-reason.ts'
import type { RecommendationRead } from '../../../src/core/model.ts'

const read = (thread = 'All 20 required checks pass.'): RecommendationRead => ({
  question: 'Merge the PR?',
  why: 'The PR touches a hold path.',
  options: [
    { op: 'merge', label: 'Merge', outcome: 'Merge the PR now.' },
    { op: 'settle', label: 'Settle', outcome: 'Mark the thread settled.' },
  ],
  thread,
  prBody: 'Adds the token gate.',
})
const card = (key: string, r: RecommendationRead | undefined, section = 'needs-you') => ({ key, presentation: { section, decision: r === undefined ? { question: 'q', why: 'w', options: [] } : { question: 'q', why: 'w', options: [], recommendationRead: r } } })
const reply = (text = '{"reason":"All 20 checks pass.","after":"The PR merges."}', stop_reason = 'end_turn') => ({ stop_reason, content: [{ type: 'text', text }] })

function harness(answer: unknown | Error = reply(), pickOp: string | null = 'merge') {
  const calls: Array<{ model: string; text: string }> = []
  const warns: string[] = []
  const changes: number[] = []
  const clock = { now: 0 }
  const reasons = createCardReason({
    call: async (body) => {
      calls.push({ model: body.model, text: body.messages[0]!.content })
      await Promise.resolve()
      if (answer instanceof Error) throw answer
      return answer
    },
    pickOf: () => pickOp ?? undefined,
    now: () => clock.now,
    onChange: () => changes.push(clock.now),
    warn: (m) => warns.push(m),
  })
  return { reasons, calls, warns, changes, clock }
}

describe('createCardReason', () => {
  it('asks Haiku once per distinct read with the picked option, keeps the reason and after, and tells onChange', async () => {
    const h = harness()
    h.reasons.sync([card('pr:o/r#1', read()), card('pr:o/r#2', read())] as never)
    await h.reasons.settled()
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]!.model).toBe('claude-haiku-5-5')
    expect(h.calls[0]!.text).toContain('Merge the PR now.')
    expect(h.reasons.get(read())).toEqual({ reason: 'All 20 checks pass.', after: 'The PR merges.' })
    expect(h.changes).toHaveLength(1)
    h.reasons.sync([card('pr:o/r#1', read())] as never)
    await h.reasons.settled()
    expect(h.calls).toHaveLength(1)
  })
  it('sends nothing for a read with no TypeSafe pick', async () => {
    const h = harness(reply(), null)
    h.reasons.sync([card('pr:o/r#1', read())] as never)
    await h.reasons.settled()
    expect(h.calls).toEqual([])
    expect(h.reasons.get(read())).toBeUndefined()
  })
  it('skips a card with no read and a card outside needs-you', async () => {
    const h = harness()
    h.reasons.sync([card('pr:o/r#1', undefined), card('pr:o/r#2', read(), 'waiting')] as never)
    await h.reasons.settled()
    expect(h.calls).toEqual([])
  })
  it('keeps no reason and logs one warning when the call fails', async () => {
    const h = harness(new Error('ANTHROPIC_API_KEY is unset'))
    h.reasons.sync([card('pr:o/r#1', read()), card('pr:o/r#2', read())] as never)
    await h.reasons.settled()
    expect(h.reasons.get(read())).toBeUndefined()
    expect(h.warns).toHaveLength(1)
    expect(h.warns[0]).toContain('ANTHROPIC_API_KEY is unset')
    expect(h.changes).toEqual([])
  })
  it('keeps no reason when the reply is a refusal', async () => {
    const h = harness(reply('{"reason":"a","after":"b"}', 'refusal'))
    h.reasons.sync([card('pr:o/r#1', read())] as never)
    await h.reasons.settled()
    expect(h.reasons.get(read())).toBeUndefined()
    expect(h.warns).toHaveLength(1)
  })
  it('keeps no reason when the call never answers within the timeout', async () => {
    const warns: string[] = []
    const reasons = createCardReason({ call: () => new Promise(() => undefined), pickOf: () => 'merge', now: () => 0, warn: (m) => warns.push(m), timeoutMs: 5 })
    reasons.sync([card('pr:o/r#1', read())] as never)
    await reasons.settled()
    expect(reasons.get(read())).toBeUndefined()
    expect(warns[0]).toContain('timed out')
  })
  it('tries a failed read again after ten minutes, and not before', async () => {
    const h = harness(new Error('down'))
    h.reasons.sync([card('pr:o/r#1', read())] as never)
    await h.reasons.settled()
    h.clock.now += 5 * 60_000
    h.reasons.sync([card('pr:o/r#1', read())] as never)
    await h.reasons.settled()
    expect(h.calls).toHaveLength(1)
    h.clock.now += 5 * 60_000
    h.reasons.sync([card('pr:o/r#1', read())] as never)
    await h.reasons.settled()
    expect(h.calls).toHaveLength(2)
    expect(h.warns).toHaveLength(2)
  })
  it('treats a different thread message as another read', async () => {
    const h = harness()
    h.reasons.sync([card('pr:o/r#1', read()), card('pr:o/r#2', read('Checks still run.'))] as never)
    await h.reasons.settled()
    expect(h.calls).toHaveLength(2)
  })
})

describe('createCardReason owner name', () => {
  it('sends the thread text and keeps the reply with the owner named as you', async () => {
    const texts: string[] = []
    const reasons = createCardReason({
      call: async (body) => {
        texts.push(body.messages[0]!.content)
        return reply('{"reason":"Only Dana can send that request.","after":"Dana merges the PR."}')
      },
      pickOf: () => 'merge',
      now: () => 0,
      warn: () => undefined,
      owner: () => ({ login: 'danaokafor', name: 'Dana Okafor' }),
    })
    const r = read('Parked waiting on Dana Okafor.')
    reasons.sync([card('pr:o/r#1', r)] as never)
    await reasons.settled()
    expect(texts[0]).toContain('Parked waiting on you.')
    expect(texts[0]).not.toMatch(/Dana/)
    expect(reasons.get(r)).toEqual({ reason: 'Only you can send that request.', after: 'You merge the PR.' })
  })
})
