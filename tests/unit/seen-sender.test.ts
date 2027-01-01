import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { acknowledge, loadAcks, type AckStorage } from '../../src/page/ack-store.js'
import { prefStorage } from '../../src/page/pref-storage.js'
import { saveNewClicked } from '../../src/page/new-clicked-store.js'
import { createSeenSender, SEEN_RETRY_MAX_MS } from '../../src/page/seen-sender.js'
import { emptySeen, type SeenKind, type SeenSnapshot } from '../../src/page/seen-model.js'
import { memoryStorage } from '../helpers/memory-storage.js'

// #898: a POST /api/rows/seen that fails is retried with backoff, so an ack survives a bridge blip.

type Entries = Record<string, string | null>

/** The bridge's `/api/rows/seen`: `down` makes every post fail, as it does while the bridge restarts or is too slow to answer. */
function fakeBridge() {
  const record: SeenSnapshot = emptySeen()
  const posts: Array<{ kind: SeenKind; entries: Entries; ok: boolean }> = []
  const at: number[] = []
  const bridge = {
    down: false,
    record,
    posts,
    at,
    save: async (kind: SeenKind, entries: Entries): Promise<void> => {
      at.push(Date.now())
      posts.push({ kind, entries, ok: !bridge.down })
      if (bridge.down) throw new Error('POST /api/rows/seen failed: 502')
      for (const [key, value] of Object.entries(entries)) {
        if (value === null) delete record[kind][key]
        else record[kind][key] = value
      }
    },
    load: async (): Promise<SeenSnapshot> => structuredClone(record),
  }
  return bridge
}

/** One tab wired as `main.tsx` wires it: storage writes go through the sender to the bridge. */
function openTab(bridge: ReturnType<typeof fakeBridge>) {
  const send = createSeenSender(bridge.save)
  return prefStorage({}, memoryStorage(), vi.fn(), send)
}

async function reload(bridge: ReturnType<typeof fakeBridge>): Promise<AckStorage> {
  const storage = prefStorage({}, memoryStorage(), vi.fn(), createSeenSender(bridge.save))
  storage.applySeen?.(await bridge.load())
  return storage
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('a refused seen-record save is dropped, not retried', () => {
  it.each([401, 403, 404])('stops after one post when the save fails with status %i', async (status) => {
    const save = vi.fn(async (_kind: SeenKind, _entries: Entries): Promise<void> => { throw Object.assign(new Error(`PATCH failed: ${status}`), { status }) })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const send = createSeenSender(save)
    send('ack', { a: '1' })
    await vi.advanceTimersByTimeAsync(SEEN_RETRY_MAX_MS * 4)
    expect(save).toHaveBeenCalledTimes(1)
    send('ack', { b: '2' })
    await vi.advanceTimersByTimeAsync(SEEN_RETRY_MAX_MS * 4)
    expect(save).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  it('still retries a 502', async () => {
    const save = vi.fn(async (_kind: SeenKind, _entries: Entries): Promise<void> => { throw Object.assign(new Error('502'), { status: 502 }) })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    createSeenSender(save)('ack', { a: '1' })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(save.mock.calls.length).toBeGreaterThan(1)
    warn.mockRestore()
  })
})

describe('a failed seen-record save is retried', () => {
  it('an ack whose first posts fail reaches the bridge once it answers, and a reload shows it', async () => {
    const bridge = fakeBridge()
    bridge.down = true
    const tab = openTab(bridge)

    acknowledge(tab, loadAcks(tab), '/p:S1', 'ready')
    await vi.advanceTimersByTimeAsync(0)
    expect(bridge.posts.map((p) => p.ok)).toEqual([false])
    expect(bridge.record.ack).toEqual({})

    await vi.advanceTimersByTimeAsync(1_000)
    expect(bridge.posts.map((p) => p.ok)).toEqual([false, false])

    bridge.down = false
    await vi.advanceTimersByTimeAsync(2_000)
    expect(bridge.posts.map((p) => p.ok)).toEqual([false, false, true])
    expect(loadAcks(await reload(bridge))).toEqual(new Map([['/p:S1', 'ready']]))
  })

  it('waits longer after each failure and never longer than the cap', async () => {
    const bridge = fakeBridge()
    bridge.down = true
    const tab = openTab(bridge)
    acknowledge(tab, loadAcks(tab), '/p:S1', 'ready')
    await vi.advanceTimersByTimeAsync(20 * SEEN_RETRY_MAX_MS)

    const gaps = bridge.at.slice(1).map((time, i) => time - bridge.at[i]!)
    expect(gaps.slice(0, 3)).toEqual([1_000, 2_000, 4_000])
    expect(Math.max(...gaps)).toBe(SEEN_RETRY_MAX_MS)
    expect(gaps.at(-1)).toBe(SEEN_RETRY_MAX_MS)
  })

  it('keys queued while the bridge is down go out together, one post per kind, when it answers', async () => {
    const bridge = fakeBridge()
    bridge.down = true
    const tab = openTab(bridge)

    acknowledge(tab, loadAcks(tab), '/p:S1', 'ready')
    acknowledge(tab, loadAcks(tab), '/p:S2', 'blocked')
    saveNewClicked(tab, new Set(['x']))
    acknowledge(tab, loadAcks(tab), '/p:S3', 'ready')
    await vi.advanceTimersByTimeAsync(0)

    bridge.down = false
    bridge.posts.length = 0
    await vi.advanceTimersByTimeAsync(SEEN_RETRY_MAX_MS)

    expect(bridge.posts).toEqual([
      { kind: 'ack', entries: { '/p:S1': 'ready', '/p:S2': 'blocked', '/p:S3': 'ready' }, ok: true },
      { kind: 'new-clicked', entries: { x: '1' }, ok: true },
    ])
    expect(bridge.record.ack).toEqual({ '/p:S1': 'ready', '/p:S2': 'blocked', '/p:S3': 'ready' })
  })

  it('a key changed again while queued sends only its latest value', async () => {
    const bridge = fakeBridge()
    bridge.down = true
    const tab = openTab(bridge)
    acknowledge(tab, loadAcks(tab), '/p:S1', 'ready')
    await vi.advanceTimersByTimeAsync(0)
    acknowledge(tab, loadAcks(tab), '/p:S1', 'merged')

    bridge.down = false
    bridge.posts.length = 0
    await vi.advanceTimersByTimeAsync(SEEN_RETRY_MAX_MS)

    expect(bridge.posts).toEqual([{ kind: 'ack', entries: { '/p:S1': 'merged' }, ok: true }])
  })

  it('a write that lands while a post is failing is not lost or overwritten by the failed value', async () => {
    const bridge = fakeBridge()
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    const save = vi.fn(async (kind: SeenKind, entries: Entries) => {
      if (save.mock.calls.length === 1) {
        await gate
        throw new Error('POST /api/rows/seen failed: 502')
      }
      await bridge.save(kind, entries)
    })
    const tab = prefStorage({}, memoryStorage(), vi.fn(), createSeenSender(save))

    acknowledge(tab, loadAcks(tab), '/p:S1', 'ready')
    await vi.advanceTimersByTimeAsync(0)
    acknowledge(tab, loadAcks(tab), '/p:S1', 'merged')
    acknowledge(tab, loadAcks(tab), '/p:S2', 'ready')
    release()
    await vi.advanceTimersByTimeAsync(SEEN_RETRY_MAX_MS)

    expect(bridge.record.ack).toEqual({ '/p:S1': 'merged', '/p:S2': 'ready' })
  })

  it('sends one post at a time and stops retrying once the queue is empty', async () => {
    const bridge = fakeBridge()
    const tab = openTab(bridge)
    acknowledge(tab, loadAcks(tab), '/p:S1', 'ready')
    await vi.advanceTimersByTimeAsync(0)
    expect(bridge.posts).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(10 * SEEN_RETRY_MAX_MS)
    expect(bridge.posts).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
