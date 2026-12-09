import { describe, expect, it } from 'vitest'
import { ROW_CHURN_LIMIT, ROW_CHURN_WINDOW_MS, createRowChurnTracker, rowKeysFields } from '../../src/page/row-churn.js'

describe('rowKeysFields', () => {
  it('lists up to 10 keys and counts the rest', () => {
    const keys = Array.from({ length: 13 }, (_, i) => `k${i}`)
    expect(rowKeysFields(keys.slice(0, 3))).toEqual({ keys: ['k0', 'k1', 'k2'] })
    expect(rowKeysFields(keys.slice(0, 10))).toEqual({ keys: keys.slice(0, 10) })
    expect(rowKeysFields(keys)).toEqual({ keys: keys.slice(0, 10), keysMore: 3 })
  })
})

describe('createRowChurnTracker', () => {
  it('reports a key once it changes more than 20 times in 60 s, once per minute', () => {
    let t = 0
    const tracker = createRowChurnTracker(() => t)
    const out = []
    for (let i = 0; i < 40; i += 1) {
      t = i * 1000
      out.push(...tracker.note(['story:a#1']))
    }
    expect(out).toEqual([{ key: 'story:a#1', changes: ROW_CHURN_LIMIT + 1, windowMs: ROW_CHURN_WINDOW_MS }])
    t = 70_000
    expect(tracker.note(['story:a#1'])).toEqual([])
  })

  it('stays quiet at 20 changes and for a slow row', () => {
    let t = 0
    const tracker = createRowChurnTracker(() => t)
    for (let i = 0; i < ROW_CHURN_LIMIT; i += 1) expect(tracker.note(['a'])).toEqual([])
    for (let i = 0; i < 50; i += 1) {
      t += 10_000
      expect(tracker.note(['slow'])).toEqual([])
    }
  })

  it('counts each key on its own', () => {
    const tracker = createRowChurnTracker(() => 0)
    for (let i = 0; i < ROW_CHURN_LIMIT; i += 1) tracker.note(['a', 'b'])
    expect(tracker.note(['a']).map((c) => c.key)).toEqual(['a'])
  })
})
