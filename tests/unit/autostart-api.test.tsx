// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

// The global fetch the page adapter calls is stubbed (the components project runs with isolate: false, so a module mock is not seen when another file loaded the adapter first).
const answers: Record<string, unknown> = {
  '/api/limits': { effective: { autostartPausedAt: null, totalAutostartsPerHour: 4 }, usage: { running: 1, autostartsLastHour: 0 } },
  '/api/frame/supply': { queue: 35, closesPerHour: 4, runwayH: 8.7, dryAt: null, autostartFull: false, startsToday: { auto: 12, manual: 1 } },
  '/api/autostart-repos': { repos: [{ repo: 'o/gated' }, { repo: 'o/open' }] },
  // Ready rows of repos whose autostart needs a label no story carries: 52 of the 53 rows the old count took for startable.
  '/api/rows': { data: [...Array.from({ length: 52 }, () => ({ repo: 'o/gated', kind: 'story' })), { repo: 'o/open', kind: 'story' }] },
}

afterEach(() => vi.unstubAllGlobals())

describe('autostartApi.load', () => {
  it('reports the hub supply queue as ready, not every ready row of an autostart repo', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://hub.test').pathname
      const body = answers[path]
      return body === undefined ? { ok: false, status: 404, json: async () => ({}) } : { ok: true, status: 200, json: async () => body }
    })
    const { autostartApi } = await import('../../src/page/autostart-api.js')
    const state = await autostartApi.load()
    expect(state.ready).toBe(35)
    expect(state).toMatchObject({ paused: false, startsThisHour: 0, perHour: 4, running: 1 })
  })
})
