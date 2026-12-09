import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { hubGet } from '../../src/github-writes/hub-get.js'

// docketship#4187: the hub sent its headers in time, then the body read aborted on the 5 s timeout. `hubGet` let the bare
// "The operation was aborted due to timeout" through, so no caller's error line named the hub or the path.
describe('hubGet', () => {
  it('names the hub and the path when the body read aborts on its timeout', async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.error(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
      },
    })
    const fetcher = (async () => new Response(body, { status: 200 })) as typeof fetch
    await expect(hubGet({ url: 'http://hub.test/', token: 't' }, '/api/row-log?layers=core', z.object({}), fetcher)).rejects.toThrow(
      'the hub at http://hub.test did not finish /api/row-log?layers=core: The operation was aborted due to timeout',
    )
  })

  // docketship#4188: the 21.2 MB row-log answer of one hub sent its headers in 0.5 to 0.8 s and finished its body in 5.5 to 8.2 s. The 5 s limit
  // covered both, so the read aborted although the hub was answering.
  describe('a body that finishes after the headers limit', () => {
    afterEach(() => { vi.useRealTimers() })

    /** A fetcher whose headers arrive at once and whose body ends `bodyMs` later; it errors the body when the request's signal aborts. */
    function slowBody(bodyMs: number, json: string): typeof fetch {
      return (async (_url: unknown, init?: RequestInit) => {
        const body = new ReadableStream({
          start(controller) {
            const timer = setTimeout(() => { controller.enqueue(new TextEncoder().encode(json)); controller.close() }, bodyMs)
            init?.signal?.addEventListener('abort', () => { clearTimeout(timer); controller.error(init.signal!.reason) })
          },
        })
        return new Response(body, { status: 200 })
      }) as typeof fetch
    }

    it('returns the parsed answer when the body ends 8.2 s after the headers', async () => {
      vi.useFakeTimers()
      const answer = hubGet({ url: 'http://hub.test', token: 't' }, '/api/row-log?layers=core', z.object({ n: z.number() }), slowBody(8200, '{"n":1}'))
      await vi.advanceTimersByTimeAsync(8200)
      await expect(answer).resolves.toEqual({ n: 1 })
    })

    it('still names the hub and the path when the body never ends', async () => {
      vi.useFakeTimers()
      const answer = hubGet({ url: 'http://hub.test', token: 't' }, '/api/row-log?layers=core', z.object({}), slowBody(10 * 60_000, '{}'))
      const assertion = expect(answer).rejects.toThrow('the hub at http://hub.test did not finish /api/row-log?layers=core')
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      await assertion
    })

    it('still gives up on headers that do not arrive within 5 s', async () => {
      vi.useFakeTimers()
      const never = ((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => { init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)) })) as typeof fetch
      const answer = hubGet({ url: 'http://hub.test', token: 't' }, '/api/row-log', z.object({}), never)
      const assertion = expect(answer).rejects.toThrow('the docketship hub is not reachable at http://hub.test')
      await vi.advanceTimersByTimeAsync(5000)
      await assertion
    })
  })
})
