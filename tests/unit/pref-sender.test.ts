import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prefStorage } from '../../src/page/pref-storage.js'
import { createPrefSender, PREF_RETRY_MAX_MS } from '../../src/page/pref-sender.js'
import { HttpFailure } from '../../src/page/retry-after.js'
import { memoryStorage } from '../helpers/memory-storage.js'

// #917: a PUT /api/me/prefs/:key that fails is retried with backoff, so a view or selection survives a bridge blip.

/** The bridge's `PUT /api/me/prefs/:key`: `down` makes every put fail, as it does while the bridge restarts or is too slow to answer. */
function fakeBridge() {
  const prefs: Record<string, string> = {}
  const puts: Array<{ key: string; value: string; ok: boolean }> = []
  const at: number[] = []
  const bridge = {
    down: false,
    prefs,
    puts,
    at,
    save: async (key: string, value: string): Promise<void> => {
      at.push(Date.now())
      puts.push({ key, value, ok: !bridge.down })
      if (bridge.down) throw new Error(`PUT /api/me/prefs/${key} failed: 502`)
      prefs[key] = value
    },
  }
  return bridge
}

/** One tab wired as `main.tsx` wires it: storage writes go through the sender to the bridge. */
function openTab(bridge: ReturnType<typeof fakeBridge>, initial: Record<string, string> = {}) {
  return prefStorage(initial, memoryStorage(), createPrefSender(bridge.save))
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('a failed preference save is retried', () => {
  it('a view whose first puts fail reaches the bridge once it answers, and a reload shows it', async () => {
    const bridge = fakeBridge()
    bridge.down = true
    const tab = openTab(bridge)

    tab.setItem('picker.groupBy', 'epic')
    await vi.advanceTimersByTimeAsync(0)
    expect(bridge.puts.map((p) => p.ok)).toEqual([false])
    expect(bridge.prefs).toEqual({})

    await vi.advanceTimersByTimeAsync(1_000)
    expect(bridge.puts.map((p) => p.ok)).toEqual([false, false])

    bridge.down = false
    await vi.advanceTimersByTimeAsync(2_000)
    expect(bridge.puts.map((p) => p.ok)).toEqual([false, false, true])

    const reloaded = openTab(bridge, bridge.prefs)
    expect(reloaded.getItem('picker.groupBy')).toBe('epic')
  })

  it('waits longer after each failure and never longer than the cap', async () => {
    const bridge = fakeBridge()
    bridge.down = true
    const tab = openTab(bridge)
    tab.setItem('picker.groupBy', 'epic')
    await vi.advanceTimersByTimeAsync(20 * PREF_RETRY_MAX_MS)

    const gaps = bridge.at.slice(1).map((time, i) => time - bridge.at[i]!)
    expect(gaps.slice(0, 3)).toEqual([1_000, 2_000, 4_000])
    expect(Math.max(...gaps)).toBe(PREF_RETRY_MAX_MS)
    expect(gaps.at(-1)).toBe(PREF_RETRY_MAX_MS)
  })

  it('a key written again while the bridge is down sends only its latest value, and a reload shows it', async () => {
    const bridge = fakeBridge()
    bridge.down = true
    const tab = openTab(bridge)
    tab.setItem('picker.groupBy', 'epic')
    await vi.advanceTimersByTimeAsync(0)
    tab.setItem('picker.groupBy', 'project')

    bridge.down = false
    bridge.puts.length = 0
    await vi.advanceTimersByTimeAsync(PREF_RETRY_MAX_MS)

    expect(bridge.puts).toEqual([{ key: 'picker.groupBy', value: 'project', ok: true }])
    expect(openTab(bridge, bridge.prefs).getItem('picker.groupBy')).toBe('project')
  })

  it('keys queued while the bridge is down each get one put when it answers', async () => {
    const bridge = fakeBridge()
    bridge.down = true
    const tab = openTab(bridge)
    tab.setItem('picker.groupBy', 'epic')
    tab.setItem('picker.view', 'blocked')
    await vi.advanceTimersByTimeAsync(0)

    bridge.down = false
    bridge.puts.length = 0
    await vi.advanceTimersByTimeAsync(PREF_RETRY_MAX_MS)

    expect(bridge.puts).toEqual([
      { key: 'picker.groupBy', value: 'epic', ok: true },
      { key: 'picker.view', value: 'blocked', ok: true },
    ])
  })

  it('a write that lands while a put is failing is not overwritten by the failed value', async () => {
    const bridge = fakeBridge()
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    const save = vi.fn(async (key: string, value: string) => {
      if (save.mock.calls.length === 1) {
        await gate
        throw new Error('PUT /api/me/prefs failed: 502')
      }
      await bridge.save(key, value)
    })
    const tab = prefStorage({}, memoryStorage(), createPrefSender(save))

    tab.setItem('picker.groupBy', 'epic')
    await vi.advanceTimersByTimeAsync(0)
    tab.setItem('picker.groupBy', 'project')
    release()
    await vi.advanceTimersByTimeAsync(PREF_RETRY_MAX_MS)

    expect(bridge.prefs).toEqual({ 'picker.groupBy': 'project' })
  })

  it('sends one put at a time and stops retrying once the queue is empty', async () => {
    const bridge = fakeBridge()
    const tab = openTab(bridge)
    tab.setItem('picker.groupBy', 'epic')
    await vi.advanceTimersByTimeAsync(0)
    expect(bridge.puts).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(10 * PREF_RETRY_MAX_MS)
    expect(bridge.puts).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a key the bridge refuses with a 4xx is dropped, and the keys queued behind it still reach the bridge', async () => {
    const bridge = fakeBridge()
    const save = vi.fn(async (key: string, value: string) => {
      if (key === 'settings:model-select') throw new HttpFailure(400, 'settings:model-select is written through its Settings route')
      await bridge.save(key, value)
    })
    const tab = prefStorage({}, memoryStorage(), createPrefSender(save))
    tab.setItem('settings:model-select', '{}')
    tab.setItem('picker.groupBy', 'epic')
    await vi.advanceTimersByTimeAsync(PREF_RETRY_MAX_MS)

    expect(save.mock.calls.filter(([key]) => key === 'settings:model-select')).toHaveLength(1)
    expect(bridge.prefs).toEqual({ 'picker.groupBy': 'epic' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a 5xx still retries', async () => {
    const bridge = fakeBridge()
    let failures = 2
    const save = vi.fn(async (key: string, value: string) => {
      if (failures-- > 0) throw new HttpFailure(503, 'could not save to the shared store')
      await bridge.save(key, value)
    })
    const tab = prefStorage({}, memoryStorage(), createPrefSender(save))
    tab.setItem('picker.groupBy', 'epic')
    await vi.advanceTimersByTimeAsync(PREF_RETRY_MAX_MS)
    expect(bridge.prefs).toEqual({ 'picker.groupBy': 'epic' })
  })
})
