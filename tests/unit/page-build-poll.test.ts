// @vitest-environment jsdom
// #2113: the page learns the bridge's build id by polling GET /api/build, since the hub's rows stream does not carry it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BUILD_POLL_MS, pollBridgeBuild } from '../../src/page/build-poll.js'

const builds: string[] = []
beforeEach(() => {
  vi.useFakeTimers()
  builds.length = 0
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ build: builds.at(-1) ?? 'none' }), { status: 200 })))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('pollBridgeBuild (#2113)', () => {
  it('reports the build at start, nothing while it is unchanged, and the new id when it changes', async () => {
    const seen: string[] = []
    let current = 'b1'
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      expect(url).toBe('/api/build')
      return new Response(JSON.stringify({ build: current }), { status: 200 })
    }))
    const stop = pollBridgeBuild((id) => seen.push(id))
    await vi.advanceTimersByTimeAsync(0)
    expect(seen).toEqual(['b1'])
    await vi.advanceTimersByTimeAsync(BUILD_POLL_MS)
    expect(seen).toEqual(['b1'])
    current = 'b2'
    await vi.advanceTimersByTimeAsync(BUILD_POLL_MS)
    expect(seen).toEqual(['b1', 'b2'])
    stop()
    current = 'b3'
    await vi.advanceTimersByTimeAsync(BUILD_POLL_MS * 2)
    expect(seen).toEqual(['b1', 'b2'])
  })

  it('skips a failed read and reports at the next interval', async () => {
    const seen: string[] = []
    let up = false
    vi.stubGlobal('fetch', vi.fn(async () => (up ? new Response(JSON.stringify({ build: 'b1' })) : Promise.reject(new TypeError('Failed to fetch')))))
    const stop = pollBridgeBuild((id) => seen.push(id))
    await vi.advanceTimersByTimeAsync(0)
    expect(seen).toEqual([])
    up = true
    await vi.advanceTimersByTimeAsync(BUILD_POLL_MS)
    expect(seen).toEqual(['b1'])
    stop()
  })
})
