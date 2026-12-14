// docketship#61: the hub asks TypeSafe once per distinct drafted card (two at a time), keeps the picked op, and calls onChange so the next rows compute shows it.
// A failed call, an answer outside the options or a pick below its thresholds leaves the card with no recommendation (#182): the failure is logged and counts as no pick; a failed card is tried again after ten minutes.
import { describe, expect, it } from 'vitest'
import { createRecommendationPick } from '../../../packages/hub/src/recommendation-pick.ts'
import type { RecommendationRead } from '../../../src/core/recommendation-pick.ts'

const read = (thread = 'The PR widens the channels to 6 mm.'): RecommendationRead => ({
  question: 'Merge the PR?',
  why: 'The PR changes the channel width.',
  options: [
    { op: 'reply', label: 'Reply to the thread', outcome: 'the thread gets your text' },
    { op: 'settle', label: 'Settle', outcome: 'mark the thread settled' },
  ],
  thread,
  prBody: 'Widens the L2L channels to 6 mm.',
})
const card = (key: string, r: RecommendationRead | undefined, section = 'needs-you') => ({ key, presentation: { section, decision: r === undefined ? { question: 'q', why: 'w', options: [] } : { question: 'q', why: 'w', options: [], recommendationRead: r } } })
const good = (op: string, fits = 0.9) => ({ answers: { option: { type: 'choice', choice: op, confidence: 0.9, probabilities: { [op]: 0.9 } }, fits: { type: 'noul', noul: fits, confidence: 0.9 } } })

function harness(answer: unknown | Error = good('settle')) {
  const calls: Array<{ state: string }> = []
  const warns: string[] = []
  const changes: number[] = []
  const clock = { now: 0 }
  const picks = createRecommendationPick({
    call: async (body) => {
      calls.push({ state: body.state })
      await Promise.resolve()
      if (answer instanceof Error) throw answer
      return answer
    },
    now: () => clock.now,
    onChange: () => changes.push(clock.now),
    warn: (m) => warns.push(m),
  })
  return { picks, calls, warns, changes, clock }
}

describe('createRecommendationPick', () => {
  it('asks for a one-option card with no thread message or PR text, from its question and why', async () => {
    const h = harness()
    const lone: RecommendationRead = { question: 'Answer the story?', why: 'The story needs an answer.', options: [{ op: 'answer', label: 'Answer', outcome: 'a thread takes your answer' }] }
    h.picks.sync([card('story:o/r#3', lone)] as never)
    await h.picks.settled()
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]!.state).toContain('Answer the story?')
  })
  it('keeps no pick when the Noul says the option does not fit, and does not ask again', async () => {
    const h = harness(good('settle', 0.1))
    h.picks.sync([card('story:o/r#1', read())] as never)
    await h.picks.settled()
    h.picks.sync([card('story:o/r#1', read())] as never)
    await h.picks.settled()
    expect(h.picks.get(read())).toBeUndefined()
    expect(h.calls).toHaveLength(1)
  })
  it('asks once for a read, keeps the picked op by the read, and tells onChange', async () => {
    const h = harness()
    h.picks.sync([card('story:o/r#1', read()), card('story:o/r#2', read())] as never)
    await h.picks.settled()
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]!.state).toContain('widens the channels to 6 mm')
    expect(h.picks.get(read())).toBe('settle')
    expect(h.changes).toHaveLength(1)
  })
  it('skips a card with no read and a card outside needs-you', async () => {
    const h = harness()
    h.picks.sync([card('story:o/r#1', undefined), card('story:o/r#2', read(), 'waiting')] as never)
    await h.picks.settled()
    expect(h.calls).toEqual([])
  })
  it('leaves the card with no recommendation and logs the error when the call fails', async () => {
    const h = harness(new Error('TypeSafe answered 500'))
    h.picks.sync([card('story:o/r#1', read())] as never)
    await h.picks.settled()
    expect(h.picks.get(read())).toBeUndefined()
    expect(h.warns).toEqual([expect.stringContaining('TypeSafe answered 500')])
    expect(h.changes).toEqual([])
  })
  it('leaves the card with no recommendation when the call never answers within the timeout', async () => {
    const warns: string[] = []
    const picks = createRecommendationPick({ call: () => new Promise(() => undefined), now: () => 0, warn: (m) => warns.push(m), timeoutMs: 5 })
    picks.sync([card('story:o/r#1', read())] as never)
    await picks.settled()
    expect(picks.get(read())).toBeUndefined()
    expect(warns[0]).toContain('timed out')
  })
  it('leaves the draft when TypeSafe answers outside the options', async () => {
    const h = harness(good('merge'))
    h.picks.sync([card('story:o/r#1', read())] as never)
    await h.picks.settled()
    expect(h.picks.get(read())).toBeUndefined()
    expect(h.warns[0]).toContain('TypeSafe answered choice "merge"')
  })
  it('keeps no pick for an answer below the thresholds, and does not ask again', async () => {
    const h = harness({ answers: { option: { type: 'choice', choice: 'settle', confidence: 0.2, probabilities: { settle: 0.3 } }, fits: { type: 'noul', noul: 0.9, confidence: 0.9 } } })
    h.picks.sync([card('story:o/r#1', read())] as never)
    await h.picks.settled()
    h.picks.sync([card('story:o/r#1', read())] as never)
    await h.picks.settled()
    expect(h.picks.get(read())).toBeUndefined()
    expect(h.calls).toHaveLength(1)
  })
  it('tries a failed read again after ten minutes, and not before', async () => {
    const h = harness(new Error('down'))
    h.picks.sync([card('story:o/r#1', read())] as never)
    await h.picks.settled()
    h.clock.now += 5 * 60_000
    h.picks.sync([card('story:o/r#1', read())] as never)
    await h.picks.settled()
    expect(h.calls).toHaveLength(1)
    h.clock.now += 6 * 60_000
    h.picks.sync([card('story:o/r#1', read())] as never)
    await h.picks.settled()
    expect(h.calls).toHaveLength(2)
  })
  it('asks again for a changed thread message', async () => {
    const h = harness()
    h.picks.sync([card('story:o/r#1', read())] as never)
    await h.picks.settled()
    h.picks.sync([card('story:o/r#1', read('A newer message.'))] as never)
    await h.picks.settled()
    expect(h.calls).toHaveLength(2)
  })
})
