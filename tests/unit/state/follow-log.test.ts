// docketship#1412, #1475: the five shared-store followers run one reload loop (backoff and stop check) and one trim check from src/state/follow-log.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BLOCK_MS, fellBehindTrim, RELOAD_DELAY_MS, reloadWithBackoff } from '../../../src/state/follow-log.js'
import { LOG_FROM_START } from '../../../src/state/state-store.js'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('follow-log constants', () => {
  it('keeps the values each follower used to define', () => {
    expect([BLOCK_MS, RELOAD_DELAY_MS]).toEqual([5000, 2000])
  })
})

describe('reloadWithBackoff', () => {
  it('waits the first delay, then runs the attempt once when it succeeds', async () => {
    const attempt = vi.fn(async () => undefined)
    const done = reloadWithBackoff({ delayMs: 2000, stopped: () => false, attempt, onFailure: vi.fn() })
    await vi.advanceTimersByTimeAsync(1999)
    expect(attempt).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await done
    expect(attempt).toHaveBeenCalledTimes(1)
  })

  it('doubles the wait after each failure, up to 30 s, and reports the next wait', async () => {
    let calls = 0
    const attempt = vi.fn(async () => {
      calls++
      if (calls <= 6) throw new Error(`boom ${calls}`)
    })
    const failures: Array<[string, number]> = []
    const done = reloadWithBackoff({ delayMs: 2000, stopped: () => false, attempt, onFailure: (err, retryInMs) => failures.push([(err as Error).message, retryInMs]) })
    // Seven waits: 2, 4, 8, 16, 30, 30 and 30 s.
    await vi.advanceTimersByTimeAsync(2000 + 4000 + 8000 + 16_000 + 30_000 + 30_000 + 30_000)
    await done
    expect(failures).toEqual([
      ['boom 1', 4000],
      ['boom 2', 8000],
      ['boom 3', 16_000],
      ['boom 4', 30_000],
      ['boom 5', 30_000],
      ['boom 6', 30_000],
    ])
    expect(attempt).toHaveBeenCalledTimes(7)
  })

  it('returns without an attempt when the follower stops during the wait', async () => {
    let stopped = false
    const attempt = vi.fn(async () => undefined)
    const done = reloadWithBackoff({ delayMs: 2000, stopped: () => stopped, attempt, onFailure: vi.fn() })
    stopped = true
    await vi.advanceTimersByTimeAsync(2000)
    await done
    expect(attempt).not.toHaveBeenCalled()
  })

  it('returns without waiting when the follower is already stopped', async () => {
    const attempt = vi.fn(async () => undefined)
    await reloadWithBackoff({ delayMs: 2000, stopped: () => true, attempt, onFailure: vi.fn() })
    expect(attempt).not.toHaveBeenCalled()
  })

  it('waits through the follower\'s own sleep when it passes one', async () => {
    const waits: number[] = []
    const sleep = vi.fn(async (ms: number) => {
      waits.push(ms)
    })
    let calls = 0
    await reloadWithBackoff({
      delayMs: 2000,
      stopped: () => false,
      sleep,
      attempt: async () => {
        if (++calls < 3) throw new Error('boom')
      },
      onFailure: vi.fn(),
    })
    expect(waits).toEqual([2000, 4000, 8000])
  })

  it('stops retrying after a failure once the follower stops', async () => {
    let stopped = false
    const attempt = vi.fn(async () => {
      stopped = true
      throw new Error('boom')
    })
    const onFailure = vi.fn()
    const done = reloadWithBackoff({ delayMs: 2000, stopped: () => stopped, attempt, onFailure })
    await vi.advanceTimersByTimeAsync(2000)
    await done
    expect(attempt).toHaveBeenCalledTimes(1)
    expect(onFailure).toHaveBeenCalledTimes(1)
  })
})

describe('fellBehindTrim', () => {
  const storeWithFirst = (first: string | null) => ({ firstCursor: vi.fn(async (_log: string) => first) })

  it('is true when the cursor is older than the first retained entry', async () => {
    const store = storeWithFirst('1700000000000-0')
    expect(await fellBehindTrim(store, 'prefs:log', '1600000000000-0')).toBe(true)
    expect(store.firstCursor).toHaveBeenCalledWith('prefs:log')
  })

  it('is false when the cursor is at or past the first retained entry', async () => {
    expect(await fellBehindTrim(storeWithFirst('1700000000000-0'), 'prefs:log', '1700000000000-0')).toBe(false)
    expect(await fellBehindTrim(storeWithFirst('1700000000000-0'), 'prefs:log', '1700000000001-0')).toBe(false)
  })

  it('is false when the log is empty', async () => {
    expect(await fellBehindTrim(storeWithFirst(null), 'prefs:log', '1600000000000-0')).toBe(false)
  })

  it('is false without a store call when the follower has read nothing yet', async () => {
    const store = storeWithFirst('1700000000000-0')
    expect(await fellBehindTrim(store, 'prefs:log', LOG_FROM_START)).toBe(false)
    expect(store.firstCursor).not.toHaveBeenCalled()
  })

  it('runs the store call through the follower\'s own `call` wrapper, naming it', async () => {
    const named: string[] = []
    const call = <T>(work: Promise<T>, what: string): Promise<T> => {
      named.push(what)
      return work
    }
    expect(await fellBehindTrim(storeWithFirst('1700000000000-0'), 'prefs:log', '1600000000000-0', call)).toBe(true)
    expect(named).toEqual(['prefs:log first cursor'])
  })
})
