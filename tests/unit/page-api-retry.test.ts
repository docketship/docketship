// @vitest-environment jsdom
// #547: the settings and views page helpers wait out a 503 Retry-After, as api.ts does.
// A restart drains for up to 50 s, so one retry after 5 s still met a 503 and Save showed `PUT /api/limits failed: 503`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { settingsApi } from '../../src/page/settings-api.js'
import { viewsApi } from '../../src/page/views-api.js'

const draining = (): Response => new Response('the bridge is restarting', { status: 503, headers: { 'retry-after': '2' } })
const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  vi.useFakeTimers()
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const cases: Array<{ name: string; path: string; call: () => Promise<unknown>; answer: unknown; expected: unknown; failure: string }> = [
  { name: 'settingsApi.projects', path: '/api/repos/projects', call: () => settingsApi.projects(), answer: { projects: [{ root: '/a' }] }, expected: [{ root: '/a' }], failure: 'GET /api/repos/projects failed: 503' },
  { name: 'viewsApi.list', path: '/api/views', call: () => viewsApi.list(), answer: { views: [{ name: 'v' }] }, expected: [{ name: 'v' }], failure: 'GET /api/views failed: 503' },
]

describe.each(cases)('$name', ({ path, call, answer, expected, failure }) => {
  it('sends the request again after the Retry-After seconds of a 503 and answers the second response', async () => {
    fetchMock.mockResolvedValueOnce(draining())
    fetchMock.mockResolvedValueOnce(json(answer))
    const pending = call()
    await vi.advanceTimersByTimeAsync(1999)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toEqual(expected)
    expect(fetchMock.mock.calls.map((c: unknown[]) => c[0])).toEqual([path, path])
  })

  it('keeps sending the request at each Retry-After while the bridge answers 503, and answers the first other response', async () => {
    fetchMock.mockResolvedValueOnce(draining()).mockResolvedValueOnce(draining()).mockResolvedValueOnce(draining()).mockResolvedValueOnce(json(answer))
    const pending = call()
    await vi.advanceTimersByTimeAsync(6000)
    await expect(pending).resolves.toEqual(expected)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('after a 503, sends the request again when the closed port rejects it while the new bridge starts', async () => {
    fetchMock.mockResolvedValueOnce(draining()).mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(json(answer))
    const pending = call()
    await vi.advanceTimersByTimeAsync(4000)
    await expect(pending).resolves.toEqual(expected)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('throws the failure message naming the restart once 90 s of 503s pass, and sends nothing after', async () => {
    fetchMock.mockImplementation(async () => draining())
    const settled = expect(call()).rejects.toThrow(`${failure} (the hub is restarting; retry in a minute)`)
    await vi.advanceTimersByTimeAsync(90_000)
    await settled
    const sent = fetchMock.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(sent)
  })

  it('throws at once with one request when the first request is rejected with no 503 before it', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(call()).rejects.toThrow('Failed to fetch')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
