// #2113: the page client backs off when the REST snapshot fails after the socket connected, and says so when the hub refuses the token.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamStatus } from '../../src/page/page-state.js'

type Handler = (...args: unknown[]) => void
const sockets: FakeSocket[] = []
class FakeSocket {
  handlers = new Map<string, Handler>()
  connects = 0
  disconnected = false
  /** The socket's Manager: the client listens for its `reconnect_attempt` for the event log. */
  io = { on: (_event: string, _handler: Handler): void => undefined }
  on(event: string, handler: Handler): this {
    this.handlers.set(event, handler)
    return this
  }
  connect(): this {
    this.connects += 1
    return this
  }
  disconnect(): this {
    this.disconnected = true
    return this
  }
  fire(event: string, ...args: unknown[]): void {
    this.handlers.get(event)?.(...args)
  }
}
vi.mock('socket.io-client', () => ({ io: () => { const socket = new FakeSocket(); sockets.push(socket); return socket } }))

const { createHubReads } = await import('../../src/page/hub-reads.js')

const health = { asOf: 'x' }
const ok = (): Response => new Response(JSON.stringify({ total: 0, limit: 5000, skew: 0, data: [] }))
const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  sockets.length = 0
})
afterEach(() => vi.useRealTimers())

const start = (fetchImpl: typeof fetch) => {
  const statuses: StreamStatus[] = []
  const reads = createHubReads({ url: 'https://hub.test', token: 't' }, { fetch: fetchImpl })
  const stop = reads.connectRows(() => undefined, undefined, (status) => statuses.push(status))
  return { socket: sockets[0] as FakeSocket, statuses, stop }
}

describe('the snapshot retry backoff (#2113)', () => {
  it('waits 1 s, 2 s, 4 s ... capped at 30 s between reconnects, and starts over after a good snapshot', async () => {
    let failing = true
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (failing) return new Response('down', { status: 503 })
      return String(url).includes('/health') ? new Response(JSON.stringify(health)) : ok()
    }) as unknown as typeof fetch
    const { socket, stop } = start(fetchImpl)
    const delays: number[] = []
    const reconnectAfter = async (ms: number): Promise<boolean> => {
      const before = socket.connects
      socket.fire('connect')
      await settle()
      await vi.advanceTimersByTimeAsync(ms - 1)
      const early = socket.connects > before
      await vi.advanceTimersByTimeAsync(1)
      delays.push(ms)
      return !early && socket.connects === before + 1
    }
    for (const ms of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) expect(await reconnectAfter(ms)).toBe(true)
    failing = false
    socket.fire('connect')
    await settle()
    failing = true
    expect(await reconnectAfter(1000)).toBe(true)
    stop()
  })

  it('does not reconnect after the page unsubscribed', async () => {
    const { socket, stop } = start((async () => new Response('down', { status: 503 })) as unknown as typeof fetch)
    socket.fire('connect')
    await settle()
    stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(socket.connects).toBe(0)
  })
})

describe('a refused token (#2113)', () => {
  it('reports refused, not reconnecting, when the socket handshake fails with a 401', () => {
    const { socket, statuses } = start((async () => ok()) as unknown as typeof fetch)
    socket.fire('connect_error', Object.assign(new Error('A valid bearer token is required'), { data: { code: 401 } }))
    expect(statuses.at(-1)?.state).toBe('refused')
  })

  it('reports reconnecting for any other handshake failure', () => {
    const { socket, statuses } = start((async () => ok()) as unknown as typeof fetch)
    socket.fire('connect_error', new Error('xhr poll error'))
    expect(statuses.at(-1)?.state).toBe('reconnecting')
  })

  it('reports refused when the REST snapshot answers 401, and does not schedule a reconnect', async () => {
    const { socket, statuses } = start((async () => new Response('no', { status: 401 })) as unknown as typeof fetch)
    socket.fire('connect')
    await settle()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(statuses.at(-1)?.state).toBe('refused')
    expect(socket.connects).toBe(0)
  })
})
