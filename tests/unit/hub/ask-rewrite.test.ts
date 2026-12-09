// docketship#4067: the hub asks TypeSafe once per distinct thread ask (two at a time), keeps the answer, and calls onChange so the next rows compute shows the picked question. A failed call keeps the
// thread's words, logs the error and counts as no answer; the ask is tried again after ten minutes.
import { describe, expect, it } from 'vitest'
import { createAskRewrite } from '../../../packages/hub/src/ask-rewrite.ts'

const SWAP = 'Run `scripts/swap-worktree-venvs.sh --apply` on a real machine, confirm `df -k` free space rose, and decide whether the swap becomes the default for new worktrees.'
const card = (key: string, threadAsk: string | undefined, section = 'needs-you', updatedAt = '2026-11-19T10:00:00.000Z') => ({ key, updatedAt, presentation: { section, decision: threadAsk === undefined ? { question: 'q', why: 'w', options: [] } : { question: threadAsk, why: 'w', options: [], threadAsk } } })
const good = { answers: { question: { choice: 'a', confidence: 0.9, probabilities: { a: 0.9, b: 0.05, c: 0.05 } }, escalation: { choice: 'data deletion', confidence: 0.6, probabilities: {} }, pending: { noul: 0.97 } } }

function harness(answer: unknown | Error = good) {
  const calls: Array<{ state: string }> = []
  const warns: string[] = []
  const changes: number[] = []
  let inFlight = 0
  let peak = 0
  const clock = { now: 0 }
  const rewrite = createAskRewrite({
    call: async (body) => {
      calls.push({ state: body.state })
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await Promise.resolve()
      inFlight -= 1
      if (answer instanceof Error) throw answer
      return answer
    },
    now: () => clock.now,
    onChange: () => changes.push(clock.now),
    warn: (m) => warns.push(m),
  })
  return { rewrite, calls, warns, changes, clock, peak: () => peak }
}

describe('createAskRewrite', () => {
  it('asks once for an ask, keeps the answer by the ask, and tells onChange', async () => {
    const h = harness()
    h.rewrite.sync([card('story:o/r#1', SWAP), card('story:o/r#2', SWAP)] as never)
    await h.rewrite.settled()
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]!.state).toContain('Story state: open')
    expect(h.rewrite.get(SWAP)).toMatchObject({ question: 'Run scripts/swap-worktree-venvs.sh --apply on a real machine?', escalation: 'data deletion' })
    expect(h.changes).toHaveLength(1)
  })
  it('skips a card with no thread ask and a card outside needs-you', async () => {
    const h = harness()
    h.rewrite.sync([card('story:o/r#1', undefined), card('story:o/r#2', SWAP, 'waiting')] as never)
    await h.rewrite.settled()
    expect(h.calls).toEqual([])
  })
  it('keeps the thread\'s words and logs the error when the call fails, and never counts it as an answer', async () => {
    const h = harness(new Error('TypeSafe answered 500'))
    h.rewrite.sync([card('story:o/r#1', SWAP)] as never)
    await h.rewrite.settled()
    expect(h.rewrite.get(SWAP)).toBeUndefined()
    expect(h.warns).toEqual([expect.stringContaining('TypeSafe answered 500')])
    expect(h.changes).toEqual([])
  })
  it('keeps the thread\'s words when TypeSafe answers outside the options', async () => {
    const h = harness({ answers: { ...good.answers, question: { choice: 'z', confidence: 0.9, probabilities: {} } } })
    h.rewrite.sync([card('story:o/r#1', SWAP)] as never)
    await h.rewrite.settled()
    expect(h.rewrite.get(SWAP)).toBeUndefined()
    expect(h.warns[0]).toContain('TypeSafe answered choice "z"')
  })
  it('tries a failed ask again after ten minutes, and not before', async () => {
    const h = harness(new Error('down'))
    h.rewrite.sync([card('story:o/r#1', SWAP)] as never)
    await h.rewrite.settled()
    h.clock.now += 5 * 60_000
    h.rewrite.sync([card('story:o/r#1', SWAP)] as never)
    await h.rewrite.settled()
    expect(h.calls).toHaveLength(1)
    h.clock.now += 6 * 60_000
    h.rewrite.sync([card('story:o/r#1', SWAP)] as never)
    await h.rewrite.settled()
    expect(h.calls).toHaveLength(2)
  })
  it('runs at most two calls at once', async () => {
    const h = harness()
    h.rewrite.sync(Array.from({ length: 6 }, (_, i) => card(`story:o/r#${i}`, `${SWAP} ${i}`)) as never)
    await h.rewrite.settled()
    expect(h.calls).toHaveLength(6)
    expect(h.peak()).toBeLessThanOrEqual(2)
  })
})
