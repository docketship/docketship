// docketship#4067: the hub checks GitHub for each needs-you card's issue or PR, at most once per interval, a few at a time. A closed or merged answer reaches `live()`, and `onChange` fires so the
// next rows compute drops the card. A failed read leaves the card as it was and is read again at the next interval.
import { describe, expect, it } from 'vitest'
import { createCardRefresh } from '../../../packages/hub/src/card-refresh.ts'

const row = (key: string, section = 'needs-you') => ({ key, kind: key.startsWith('pr:') ? 'pr' : key.startsWith('epic:') ? 'epic' : key.startsWith('story:') ? 'story' : 'env', repo: 'o/r', presentation: { section } })
const START = Date.parse('2026-11-24T12:00:00.000Z')

function harness(answers: Record<string, 'open' | 'closed' | 'merged' | Error> = {}) {
  const reads: string[] = []
  const changes: number[] = []
  let inFlight = 0
  let peak = 0
  const clock = { now: START }
  const refresh = createCardRefresh({
    readState: async (repo, kind, number) => {
      const key = `${kind}:${repo}#${number}`
      reads.push(key)
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await Promise.resolve()
      inFlight -= 1
      const answer = answers[key] ?? 'open'
      if (answer instanceof Error) throw answer
      return answer
    },
    now: () => clock.now,
    onChange: () => changes.push(clock.now),
    warn: () => {},
  })
  return { refresh, reads, changes, clock, peak: () => peak }
}

describe('createCardRefresh', () => {
  it('reads each needs-you issue and PR once and stamps when it checked', async () => {
    const h = harness()
    h.refresh.sync([row('story:o/r#5'), row('pr:o/r#7'), row('epic:o/r#9')] as never)
    await h.refresh.settled()
    expect(h.reads.sort()).toEqual(['epic:o/r#9', 'pr:o/r#7', 'story:o/r#5'])
    expect(h.refresh.live().get('pr:o/r#7')).toEqual({ state: 'open', checkedAt: '2026-11-24T12:00:00.000Z' })
  })

  it('skips a row outside needs-you and an env row', async () => {
    const h = harness()
    h.refresh.sync([row('story:o/r#5', 'waiting'), row('env:o/r#develop')] as never)
    await h.refresh.settled()
    expect(h.reads).toEqual([])
  })

  it('reads a card again only after the interval, and calls onChange when a card turns closed or merged', async () => {
    const h = harness({ 'pr:o/r#7': 'merged' })
    h.refresh.sync([row('pr:o/r#7')] as never)
    await h.refresh.settled()
    expect(h.changes).toHaveLength(1)
    h.clock.now += 60_000
    h.refresh.sync([row('pr:o/r#7')] as never)
    await h.refresh.settled()
    expect(h.reads).toHaveLength(1)
    h.clock.now += 10 * 60_000
    h.refresh.sync([row('pr:o/r#7')] as never)
    await h.refresh.settled()
    expect(h.reads).toHaveLength(2)
    expect(h.changes).toHaveLength(1)
  })

  it('keeps the last answer when a read fails, and reads again at the next interval', async () => {
    const h = harness({ 'story:o/r#5': new Error('gh down') })
    h.refresh.sync([row('story:o/r#5')] as never)
    await h.refresh.settled()
    expect(h.refresh.live().has('story:o/r#5')).toBe(false)
    h.clock.now += 6 * 60_000
    h.refresh.sync([row('story:o/r#5')] as never)
    await h.refresh.settled()
    expect(h.reads).toHaveLength(2)
  })

  it('runs at most four reads at once', async () => {
    const h = harness()
    h.refresh.sync(Array.from({ length: 12 }, (_, i) => row(`story:o/r#${i + 1}`)) as never)
    await h.refresh.settled()
    expect(h.reads).toHaveLength(12)
    expect(h.peak()).toBeLessThanOrEqual(4)
  })
})
