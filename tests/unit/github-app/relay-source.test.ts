// LIVE-7 (#138): reqts/live-7-relay.md "Bridge side". The relay source opens GET /bridge with the saved session,
// maps ready and delivery frames onto the sink, and reconnects with ?after=<last id> on a backoff.
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRelaySource, type RelaySocket, type RelaySocketFactory, type RelaySourceOptions } from '../../../src/github-app/relay-source.js'
import type { Delivery, DeliverySink } from '../../../src/producer/runtime/deliveries.js'
import { fakeClock } from '../../helpers/fake-clock.js'

class FakeSocket implements RelaySocket {
  sent: string[] = []
  closed = false
  private messageFns: Array<(data: unknown) => void> = []
  private closeFns: Array<(code: number) => void> = []
  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {}
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.closed = true
  }
  onMessage(fn: (data: unknown) => void): void {
    this.messageFns.push(fn)
  }
  onClose(fn: (code: number) => void): void {
    this.closeFns.push(fn)
  }
  receive(frame: unknown): void {
    const data = typeof frame === 'string' ? frame : JSON.stringify(frame)
    for (const fn of this.messageFns) fn(data)
  }
  drop(code = 1006): void {
    for (const fn of this.closeFns) fn(code)
  }
}

const READY = (repos: string[], extra: { resumed?: boolean; head?: string | null } = {}) => ({ type: 'ready', repos, resumed: false, head: null, ...extra })
const DELIVERY = (id: string, repo: string) => ({ type: 'delivery', id, repo, event: 'push' })

function harness(session = 'sess-1', over: Partial<RelaySourceOptions> = {}) {
  const clock = fakeClock(1_000_000)
  const sockets: FakeSocket[] = []
  const openedAt: number[] = []
  const events: string[] = []
  const logs: string[] = []
  const socket: RelaySocketFactory = (url, headers) => {
    const s = new FakeSocket(url, headers)
    sockets.push(s)
    openedAt.push(clock.now())
    return s
  }
  const raw: Delivery[] = []
  const sink: DeliverySink = {
    connected: (repos) => void events.push(`connected ${repos.join(',')}`),
    delivery: (delivery) => {
      raw.push(delivery)
      const { id, repo, pr } = delivery
      events.push(`delivery ${id} ${repo}${pr === undefined ? '' : ` pr ${pr}`}`)
    },
  }
  const probes: Array<{ url: string; method: string; headers: Headers }> = []
  let probeAnswer: () => Promise<Response> = async () => new Response(null, { status: 426 })
  const doFetch: typeof fetch = async (input, init) => {
    probes.push({ url: String(input), method: init?.method ?? 'GET', headers: new Headers(init?.headers) })
    return probeAnswer()
  }
  const source = createRelaySource({ url: 'https://relay.example.dev', session, log: (m) => logs.push(m), clock, socket, fetch: doFetch, renew: async () => null, ...over })
  const start = () => source.connect(sink)
  const answerProbe = (answer: () => Promise<Response>): void => {
    probeAnswer = answer
  }
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
  const last = (): FakeSocket => {
    const s = sockets[sockets.length - 1]
    if (s === undefined) throw new Error('no socket opened')
    return s
  }
  return { clock, sockets, openedAt, events, logs, start, last, sink, raw, source, probes, answerProbe, settle }
}

describe('createRelaySource', () => {
  it('opens wss://<relay>/bridge with the session as a bearer token and no ?after on the first connect', () => {
    const h = harness('sess-abc')
    h.start()
    expect(h.sockets).toHaveLength(1)
    const url = new URL(h.last().url)
    expect(url.protocol).toBe('wss:')
    expect(url.host).toBe('relay.example.dev')
    expect(url.pathname).toBe('/bridge')
    expect(url.search).toBe('')
    expect(h.last().headers).toEqual({ Authorization: 'Bearer sess-abc' })
  })

  it('calls sink.connected with the repos in a ready frame and sink.delivery({ id, repo }) for each delivery frame', () => {
    const h = harness()
    h.start()
    h.last().receive(READY(['o/a', 'o/b']))
    h.last().receive(DELIVERY('g-1', 'o/a'))
    h.last().receive(DELIVERY('g-2', 'o/b'))
    expect(h.events).toEqual(['connected o/a,o/b', 'delivery g-1 o/a', 'delivery g-2 o/b'])
  })

  it('passes the pr of a delivery frame to sink.delivery, and leaves it off a frame that names none', () => {
    const h = harness()
    h.start()
    h.last().receive(READY(['o/a']))
    h.last().receive({ ...DELIVERY('g-1', 'o/a'), event: 'pull_request', pr: 42 })
    h.last().receive(DELIVERY('g-2', 'o/a'))
    expect(h.events).toEqual(['connected o/a', 'delivery g-1 o/a pr 42', 'delivery g-2 o/a'])
  })

  it('passes the event and state patch of a delivery frame to sink.delivery (#1134)', () => {
    const h = harness()
    h.start()
    h.last().receive({ type: 'delivery', id: 'g-1', repo: 'o/a', event: 'issues', issue: 9, state: { action: 'edited', issue: { number: 9 } } })

    expect(h.raw).toEqual([{ id: 'g-1', repo: 'o/a', event: 'issues', issue: 9, state: { action: 'edited', issue: { number: 9 } } }])
  })

  it('passes the event name of a frame that carries no state patch to sink.delivery (#2185)', () => {
    const h = harness()
    h.start()
    h.last().receive({ type: 'delivery', id: 'g-1', repo: 'o/a', event: 'push' })

    expect(h.raw).toEqual([{ id: 'g-1', repo: 'o/a', event: 'push' }])
  })

  it('delivers a frame whose pr is not a positive integer as a whole-repo delivery', () => {
    const h = harness()
    h.start()
    h.last().receive({ ...DELIVERY('g-1', 'o/a'), pr: '42' })
    h.last().receive({ ...DELIVERY('g-2', 'o/a'), pr: 0 })
    expect(h.events).toEqual(['delivery g-1 o/a', 'delivery g-2 o/a'])
  })

  it('ignores a frame that is not a ready or delivery message, logs it, and keeps the connection', () => {
    const h = harness()
    h.start()
    h.last().receive('not json')
    h.last().receive({ type: 'delivery', id: 5 })
    h.last().receive({ type: 'surprise' })
    h.last().receive(DELIVERY('g-1', 'o/a'))
    expect(h.events).toEqual(['delivery g-1 o/a'])
    expect(h.logs.length).toBeGreaterThan(0)
    expect(h.last().closed).toBe(false)
  })

  it('keeps reading after a sink call throws, and logs the failure', () => {
    const h = harness()
    const events: string[] = []
    h.source.connect({
      connected: () => undefined,
      delivery: ({ id }) => {
        events.push(id)
        if (id === 'g-1') throw new Error('sink broke')
      },
    })
    h.last().receive(DELIVERY('g-1', 'o/a'))
    h.last().receive(DELIVERY('g-2', 'o/a'))
    expect(events).toEqual(['g-1', 'g-2'])
    expect(h.logs.some((l) => l.includes('sink broke'))).toBe(true)
  })

  it('on close calls sink.connected([]) and reconnects after 1 s with ?after=<last delivery id>', () => {
    const h = harness()
    h.start()
    h.last().receive(READY(['o/a']))
    h.last().receive(DELIVERY('g-1', 'o/a'))
    h.last().receive(DELIVERY('g-2', 'o/a'))
    h.last().drop()
    expect(h.events.at(-1)).toBe('connected ')
    expect(h.sockets).toHaveLength(1)
    h.clock.fireNext()
    expect(h.sockets).toHaveLength(2)
    expect(h.openedAt[1]! - h.openedAt[0]!).toBe(1000)
    expect(new URL(h.last().url).searchParams.get('after')).toBe('g-2')
    expect(h.last().headers).toEqual({ Authorization: 'Bearer sess-1' })
  })

  it('reconnects without ?after when no delivery arrived yet', () => {
    const h = harness()
    h.start()
    h.last().drop()
    h.clock.fireNext()
    expect(new URL(h.last().url).search).toBe('')
  })

  it('backs off 1, 2, 4 ... capped at 60 s between failed connects, and resets to 1 s after a ready', () => {
    const h = harness()
    h.start()
    for (let i = 0; i < 8; i += 1) {
      h.last().drop()
      h.clock.fireNext()
    }
    const gaps = h.openedAt.slice(1).map((at, i) => (at - h.openedAt[i]!) / 1000)
    expect(gaps).toEqual([1, 2, 4, 8, 16, 32, 60, 60])
    h.last().receive(READY(['o/a']))
    h.last().drop()
    h.clock.fireNext()
    expect((h.openedAt.at(-1)! - h.openedAt.at(-2)!) / 1000).toBe(1)
  })

  it('on close code 4401 with a renew, asks for a new session once and reconnects with it, without waiting on the backoff clock', async () => {
    const renews: number[] = []
    const h = harness('sess-old', {
      renew: async () => {
        renews.push(h.clock.now())
        return 'sess-new'
      },
    })
    h.start()
    h.last().receive(READY(['o/a']))
    h.last().drop(4401)
    await h.settle()
    expect(renews).toEqual([1_000_000])
    expect(h.sockets).toHaveLength(2)
    expect(h.last().headers).toEqual({ Authorization: 'Bearer sess-new' })
    expect(h.logs).toEqual([
      'relay: closed with code 4401 (GitHub no longer accepts the session); renewing the session',
      'relay: renewed the session; reconnecting',
    ])
  })

  it('on close code 4401 whose renew answers nothing, logs that relay-login must run again and stops', async () => {
    const h = harness('sess-old', { renew: async () => null })
    h.start()
    h.last().receive(READY(['o/a']))
    h.last().drop(4401)
    await h.settle()
    expect(h.sockets).toHaveLength(1)
    expect(h.logs).toEqual([
      'relay: closed with code 4401 (GitHub no longer accepts the session); renewing the session',
      'relay: could not renew the session; run relay-login, then restart serve',
    ])
  })

  it('on close code 4401 whose renew throws, logs the reason and stops instead of spinning', async () => {
    const h = harness('sess-old', {
      renew: async () => {
        throw new Error('bad_refresh_token')
      },
    })
    h.start()
    h.last().receive(READY(['o/a']))
    h.last().drop(4401)
    await h.settle()
    expect(h.sockets).toHaveLength(1)
    expect(h.logs.at(-1)).toBe('relay: could not renew the session (bad_refresh_token); run relay-login, then restart serve')
  })

  it('sends the text "ping" every 30 s and keeps the socket when "pong" comes back within 10 s', () => {
    const h = harness()
    h.start()
    expect(h.clock.fireNext()).toBe(1_000_000 + 30_000)
    expect(h.last().sent).toEqual(['ping'])
    h.last().receive('pong')
    expect(h.clock.fireNext()).toBe(1_000_000 + 60_000)
    expect(h.last().sent).toEqual(['ping', 'ping'])
    h.last().receive('pong')
    expect(h.last().closed).toBe(false)
    expect(h.sockets).toHaveLength(1)
    expect(h.logs).toEqual([])
  })

  it('closes the socket when no "pong" arrives within 10 s of a ping, then reconnects', () => {
    const h = harness()
    h.start()
    h.last().receive(READY(['o/a']))
    h.clock.fireNext()
    const first = h.last()
    expect(h.clock.fireNext()).toBe(1_000_000 + 40_000)
    expect(first.closed).toBe(true)
    expect(h.events.at(-1)).toBe('connected ')
    expect(h.sockets).toHaveLength(1)
    h.clock.fireNext()
    expect(h.sockets).toHaveLength(2)
    expect(h.openedAt[1]! - 1_040_000).toBe(1000)
  })

  it('adopts the head of a ready frame as its last id when no delivery arrived, and reconnects with ?after=<head>', () => {
    const h = harness()
    h.start()
    h.last().receive(READY(['o/a'], { head: 'g-7' }))
    h.last().drop()
    h.clock.fireNext()
    expect(new URL(h.last().url).searchParams.get('after')).toBe('g-7')
  })

  it('keeps its own last delivery id when a later ready frame carries a newer head', () => {
    const h = harness()
    h.start()
    h.last().receive(READY(['o/a']))
    h.last().receive(DELIVERY('g-1', 'o/a'))
    h.last().drop()
    h.clock.fireNext()
    h.last().receive(READY(['o/a'], { resumed: true, head: 'g-5' }))
    h.last().drop()
    h.clock.fireNext()
    expect(new URL(h.last().url).searchParams.get('after')).toBe('g-1')
  })

  it('adopts the head as its last id when ready says resumed false for a connect that sent ?after', () => {
    const h = harness()
    h.start()
    h.last().receive(READY(['o/a']))
    h.last().receive(DELIVERY('g-1', 'o/a'))
    h.last().drop()
    h.clock.fireNext()
    expect(new URL(h.last().url).searchParams.get('after')).toBe('g-1')
    h.last().receive(READY(['o/a'], { resumed: false, head: 'g-9' }))
    h.last().drop()
    h.clock.fireNext()
    expect(new URL(h.last().url).searchParams.get('after')).toBe('g-9')
  })

  it('keeps its last id when ready says resumed false with a null head', () => {
    const h = harness()
    h.start()
    h.last().receive(READY(['o/a']))
    h.last().receive(DELIVERY('g-1', 'o/a'))
    h.last().drop()
    h.clock.fireNext()
    h.last().receive(READY(['o/a'], { resumed: false, head: null }))
    h.last().drop()
    h.clock.fireNext()
    expect(new URL(h.last().url).searchParams.get('after')).toBe('g-1')
  })

  it('reconnects without ?after when ready carries a null head and no delivery arrived', () => {
    const h = harness()
    h.start()
    h.last().receive(READY(['o/a'], { head: null }))
    h.last().drop()
    h.clock.fireNext()
    expect(new URL(h.last().url).search).toBe('')
  })

  it('logs one line when ready says resumed false for a connect that sent ?after', () => {
    const h = harness()
    h.start()
    h.last().receive(READY(['o/a']))
    h.last().receive(DELIVERY('g-1', 'o/a'))
    h.last().drop()
    h.clock.fireNext()
    h.last().receive(READY(['o/a'], { resumed: false, head: 'g-9' }))
    h.last().receive(READY(['o/a'], { resumed: false, head: 'g-9' }))
    expect(h.logs.filter((l) => l.includes('no longer holds'))).toEqual([
      'relay: the relay no longer holds delivery g-1; covered repos refresh on their 10-minute re-check',
    ])
  })

  it('logs nothing about a missing delivery when resumed is false without ?after, or true with it', () => {
    const h = harness()
    h.start()
    h.last().receive(READY(['o/a'], { resumed: false }))
    h.last().receive(DELIVERY('g-1', 'o/a'))
    h.last().drop()
    h.clock.fireNext()
    h.last().receive(READY(['o/a'], { resumed: true }))
    expect(h.logs.filter((l) => l.includes('no longer holds'))).toEqual([])
  })

  it('accepts a ready frame without resumed or head (a relay older than this bridge)', () => {
    const h = harness()
    h.start()
    h.last().receive({ type: 'ready', repos: ['o/a'] })
    expect(h.events).toEqual(['connected o/a'])
  })

  it('on close 4000 reconnects at once with ?after and takes no backoff step', () => {
    const h = harness()
    h.start()
    h.last().receive(READY(['o/a']))
    h.last().receive(DELIVERY('g-1', 'o/a'))
    h.last().drop(4000)
    expect(h.events.at(-1)).toBe('connected ')
    expect(h.sockets).toHaveLength(2)
    expect(h.openedAt[1]! - h.openedAt[0]!).toBe(0)
    expect(new URL(h.last().url).searchParams.get('after')).toBe('g-1')
    h.last().drop(1006)
    h.clock.fireNext()
    expect(h.openedAt[2]! - h.openedAt[1]!).toBe(1000)
  })

  it('on close 4000 before any ready waits the normal backoff, so a relay that sends 4000 on connect cannot spin the bridge', () => {
    const h = harness()
    h.start()
    h.last().drop(4000)
    expect(h.sockets).toHaveLength(1)
    h.clock.fireNext()
    expect(h.sockets).toHaveLength(2)
    expect(h.openedAt[1]! - h.openedAt[0]!).toBe(1000)
  })

  it('logs each close once with its code and the next delay', () => {
    const h = harness()
    h.start()
    h.last().receive(READY(['o/a']))
    h.last().drop(1006)
    expect(h.logs).toEqual(['relay: closed with code 1006; reconnecting in 1 s'])
    h.clock.fireNext()
    h.last().drop(1001)
    expect(h.logs).toEqual(['relay: closed with code 1006; reconnecting in 1 s', 'relay: closed with code 1001; reconnecting in 2 s'])
  })

  it('logs a 4000 close once, as an immediate reconnect', () => {
    const h = harness()
    h.start()
    h.last().receive(READY(['o/a']))
    h.last().drop(4000)
    expect(h.logs).toEqual(['relay: closed with code 4000; reconnecting now'])
  })

  it('after a close with no ready, makes one plain GET of <relay>/bridge with Authorization and no Upgrade header', async () => {
    const h = harness('sess-probe')
    h.start()
    h.last().drop(1006)
    await h.settle()
    expect(h.probes).toHaveLength(1)
    expect(h.probes[0]!.url).toBe('https://relay.example.dev/bridge')
    expect(h.probes[0]!.method).toBe('GET')
    expect(h.probes[0]!.headers.get('authorization')).toBe('Bearer sess-probe')
    expect(h.probes[0]!.headers.has('upgrade')).toBe(false)
  })

  it('does not make that GET when the socket had received ready', async () => {
    const h = harness()
    h.start()
    h.last().receive(READY(['o/a']))
    h.last().drop(1006)
    await h.settle()
    expect(h.probes).toEqual([])
  })

  it('#1563: with a renew, a GET that answers 401 asks for a new session once and reconnects with it at once', async () => {
    let renews = 0
    const h = harness('sess-old', {
      renew: async () => {
        renews += 1
        return 'sess-new'
      },
    })
    h.answerProbe(async () => new Response(null, { status: 401 }))
    h.start()
    h.last().drop(1006)
    await h.settle()
    expect(renews).toBe(1)
    expect(h.sockets).toHaveLength(2)
    expect(h.last().headers).toEqual({ Authorization: 'Bearer sess-new' })
    expect(h.clock.scheduled()).toBe(1)
    expect(h.logs).toEqual([
      'relay: closed with code 1006; reconnecting in 1 s',
      'relay: relay rejected the session; renewing the session',
      'relay: renewed the session; reconnecting',
    ])
  })

  it('#1563: closes the socket the backoff opened before a 401 renew reconnects, so the old session sends nothing more', async () => {
    const h = harness('sess-old', { renew: async () => 'sess-new' })
    let answer401!: () => void
    h.answerProbe(() => new Promise<Response>((resolve) => (answer401 = () => resolve(new Response(null, { status: 401 })))))
    h.start()
    h.last().drop(1006)
    h.clock.fireNext()
    const second = h.last()
    answer401()
    await h.settle()
    expect(second.closed).toBe(true)
    second.drop(1006)
    expect(h.sockets).toHaveLength(3)
    expect(h.last().headers).toEqual({ Authorization: 'Bearer sess-new' })
  })

  it('#1563: a 401 whose renew answers nothing logs that relay-login must run again and stops', async () => {
    const h = harness('sess-old', { renew: async () => null })
    h.answerProbe(async () => new Response(null, { status: 401 }))
    h.start()
    h.last().drop(1006)
    await h.settle()
    expect(h.clock.scheduled()).toBe(0)
    expect(h.sockets).toHaveLength(1)
    expect(h.logs).toEqual([
      'relay: closed with code 1006; reconnecting in 1 s',
      'relay: relay rejected the session; renewing the session',
      'relay: could not renew the session; run relay-login, then restart serve',
    ])
  })

  it('keeps the backoff when the GET answers 426, 502, or fails', async () => {
    for (const answer of [async () => new Response(null, { status: 426 }), async () => new Response(null, { status: 502 }), async (): Promise<Response> => Promise.reject(new TypeError('fetch failed'))]) {
      const h = harness()
      h.answerProbe(answer)
      h.start()
      h.last().drop(1006)
      await h.settle()
      expect(h.clock.scheduled()).toBe(1)
      h.clock.fireNext()
      expect(h.sockets).toHaveLength(2)
      expect(h.logs).toEqual(['relay: closed with code 1006; reconnecting in 1 s'])
    }
  })

  it('closes the socket the backoff already opened when a slow GET answers 401 afterwards', async () => {
    const h = harness()
    let answer401!: () => void
    h.answerProbe(() => new Promise<Response>((resolve) => (answer401 = () => resolve(new Response(null, { status: 401 })))))
    h.start()
    h.last().drop(1006)
    h.clock.fireNext()
    const second = h.last()
    answer401()
    await h.settle()
    expect(second.closed).toBe(true)
    second.drop(1006)
    expect(h.clock.scheduled()).toBe(0)
    expect(h.sockets).toHaveLength(2)
    expect(h.logs.at(-1)).toBe('relay: could not renew the session; run relay-login, then restart serve')
  })

  it('ignores a GET that answers 401 after stop', async () => {
    const h = harness()
    let answer401!: () => void
    h.answerProbe(() => new Promise<Response>((resolve) => (answer401 = () => resolve(new Response(null, { status: 401 })))))
    const stop = h.start()
    h.last().drop(1006)
    stop()
    answer401()
    await h.settle()
    expect(h.logs).toEqual(['relay: closed with code 1006; reconnecting in 1 s'])
  })

  it('ignores a GET that answers 401 after a later ready proved the session works', async () => {
    const h = harness()
    let answer401!: () => void
    h.answerProbe(() => new Promise<Response>((resolve) => (answer401 = () => resolve(new Response(null, { status: 401 })))))
    h.start()
    h.last().drop(1006)
    h.clock.fireNext()
    h.last().receive(READY(['o/a']))
    answer401()
    await h.settle()
    expect(h.last().closed).toBe(false)
    expect(h.logs).toEqual(['relay: closed with code 1006; reconnecting in 1 s'])
  })

  it('stop closes the socket, cancels every timer, tells the sink it disconnected, and ignores later frames', () => {
    const h = harness()
    const stop = h.start()
    h.last().receive(READY(['o/a']))
    const socket = h.last()
    expect(h.clock.scheduled()).toBeGreaterThan(0)
    stop()
    expect(socket.closed).toBe(true)
    expect(h.clock.scheduled()).toBe(0)
    expect(h.events.at(-1)).toBe('connected ')
    const before = h.events.length
    socket.receive(DELIVERY('late', 'o/a'))
    socket.drop()
    expect(h.events).toHaveLength(before)
    expect(h.clock.scheduled()).toBe(0)
    expect(h.sockets).toHaveLength(1)
  })

  it('stop during the reconnect wait cancels the reconnect', () => {
    const h = harness()
    const stop = h.start()
    h.last().drop()
    expect(h.clock.scheduled()).toBe(1)
    stop()
    expect(h.clock.scheduled()).toBe(0)
    expect(h.sockets).toHaveLength(1)
  })

  it('treats a socket that cannot be built as a failed connect and retries on the backoff', () => {
    const clock = fakeClock(0)
    const logs: string[] = []
    let attempts = 0
    const source = createRelaySource({
      url: 'https://relay.example.dev',
      session: 's',
      log: (m) => logs.push(m),
      clock,
      renew: async () => null,
      socket: () => {
        attempts += 1
        throw new Error('bad url')
      },
    })
    const stop = source.connect({ connected: () => undefined, delivery: () => undefined })
    expect(attempts).toBe(1)
    expect(logs.some((l) => l.includes('bad url'))).toBe(true)
    clock.fireNext()
    expect(attempts).toBe(2)
    stop()
    expect(clock.scheduled()).toBe(0)
  })
})

// docketship#5123: every `connected([])` that means the socket closed carries the line the source logs, so the hub can say why the relay is down.
describe('createRelaySource close reasons', () => {
  const connectRecording = (h: ReturnType<typeof harness>, over: Partial<RelaySourceOptions> = {}) => {
    const calls: Array<{ repos: string[]; reason: string | undefined }> = []
    const source = Object.keys(over).length === 0 ? h.source : createRelaySource({ url: 'https://relay.example.dev', session: 'sess-1', log: (m) => h.logs.push(m), clock: h.clock, renew: async () => null, ...over })
    const stop = source.connect({ connected: (repos, info) => void calls.push({ repos: [...repos], reason: info?.reason }), delivery: () => undefined })
    return { calls, stop }
  }

  it('sends no reason with the repos of a ready frame, and the close code with a close', () => {
    const h = harness()
    const { calls } = connectRecording(h)
    h.last().receive(READY([]))
    h.last().drop(1006)
    expect(calls).toEqual([{ repos: [], reason: undefined }, { repos: [], reason: 'closed with code 1006' }])
  })

  it('says GitHub no longer accepts the session on 4401, then that the renewal failed', async () => {
    const h = harness()
    const { calls } = connectRecording(h)
    h.last().receive(READY(['o/a']))
    h.last().drop(4401)
    await h.settle()
    expect(calls.map((call) => call.reason)).toEqual([undefined, 'closed with code 4401 (GitHub no longer accepts the session)', 'could not renew the session; run relay-login, then restart serve'])
  })

  it('names the error of a renewal that throws', async () => {
    const h = harness('sess-1', { renew: async () => { throw new Error('token revoked') } })
    const { calls } = connectRecording(h)
    h.last().drop(4401)
    await h.settle()
    expect(calls.at(-1)?.reason).toBe('could not renew the session (token revoked); run relay-login, then restart serve')
  })

  it('names the error of a socket that cannot be opened', () => {
    const h = harness()
    const { calls, stop } = connectRecording(h, { socket: () => { throw new Error('bad url') } })
    expect(calls).toEqual([{ repos: [], reason: 'cannot open the socket (bad url)' }])
    stop()
  })

  it('says the client was stopped when a connected source is stopped', () => {
    const h = harness()
    const { calls, stop } = connectRecording(h)
    h.last().receive(READY(['o/a']))
    stop()
    expect(calls.at(-1)).toEqual({ repos: [], reason: 'the relay client was stopped' })
  })
})

/** A stand-in for Node's global WebSocket that a test drives by hand: it emits the events a test names and nothing else. */
class FakeGlobalWebSocket {
  static instances: FakeGlobalWebSocket[] = []
  private listeners = new Map<string, Array<(event: unknown) => void>>()
  constructor(
    readonly url: string,
    readonly init: unknown,
  ) {
    FakeGlobalWebSocket.instances.push(this)
  }
  addEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
  }
  emit(type: string, event: unknown = {}): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event)
  }
  send(): void {}
  close(): void {}
}

// Node 22 (undici 6.22) fires `error` and never `close` when the upgrade gets a non-101 reply; Node 24 fires `error`, then `close` 1006.
describe('createRelaySource with a global WebSocket that fires error, close, or both', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    FakeGlobalWebSocket.instances = []
  })

  function start() {
    vi.stubGlobal('WebSocket', FakeGlobalWebSocket)
    FakeGlobalWebSocket.instances = []
    const clock = fakeClock(1_000_000)
    const logs: string[] = []
    const events: string[] = []
    const probes: string[] = []
    const doFetch: typeof fetch = async (input) => {
      probes.push(String(input))
      return new Response(null, { status: 426 })
    }
    const source = createRelaySource({ url: 'https://relay.example.dev', session: 'sess-1', log: (m) => logs.push(m), clock, fetch: doFetch, renew: async () => null })
    const stop = source.connect({ connected: (repos) => void events.push(`connected ${repos.join(',')}`), delivery: () => undefined })
    const socket = (): FakeGlobalWebSocket => {
      const s = FakeGlobalWebSocket.instances.at(-1)
      if (s === undefined) throw new Error('no socket opened')
      return s
    }
    return { clock, logs, events, probes, socket, stop }
  }

  it('treats an error with no close as a close with code 1006: sink.connected([]), one log line, one reconnect, one probe', async () => {
    const h = start()
    h.socket().emit('error')
    expect(h.logs).toEqual(['relay: closed with code 1006; reconnecting in 1 s'])
    expect(h.events).toEqual(['connected '])
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(h.probes).toEqual(['https://relay.example.dev/bridge'])
    h.clock.fireNext()
    expect(FakeGlobalWebSocket.instances).toHaveLength(2)
    h.stop()
  })

  it('runs the close path once when an error is followed by a close with code 1006', async () => {
    const h = start()
    h.socket().emit('error')
    h.socket().emit('close', { code: 1006 })
    expect(h.logs).toEqual(['relay: closed with code 1006; reconnecting in 1 s'])
    expect(h.events).toEqual(['connected '])
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(h.probes).toHaveLength(1)
    h.clock.fireNext()
    expect(FakeGlobalWebSocket.instances).toHaveLength(2)
    expect(h.clock.scheduled()).toBe(1)
    h.stop()
  })

  it('runs the close path once when a close is followed by an error', () => {
    const h = start()
    h.socket().emit('close', { code: 1006 })
    h.socket().emit('error')
    expect(h.logs).toEqual(['relay: closed with code 1006; reconnecting in 1 s'])
    h.stop()
  })

  it('keeps the code of a close that arrives with no error', () => {
    const h = start()
    h.socket().emit('close', { code: 4401 })
    expect(h.logs[0]).toBe('relay: closed with code 4401 (GitHub no longer accepts the session); renewing the session')
    h.stop()
  })
})

describe('createRelaySource with the default socket (Node global WebSocket)', () => {
  const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
  let server: Server | null = null
  const open: Duplex[] = []
  afterEach(async () => {
    for (const s of open.splice(0)) s.destroy()
    await new Promise<void>((resolve) => (server === null ? resolve() : void server.close(() => resolve())))
    server = null
  })

  it('sends Authorization on the upgrade, delivers text frames, and reads close code 4401', async () => {
    const seen: { authorization?: string; url?: string } = {}
    const textFrame = (value: unknown): Buffer => {
      const payload = Buffer.from(JSON.stringify(value))
      return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
    }
    server = createServer()
    server.on('upgrade', (req, socket) => {
      open.push(socket)
      seen.authorization = req.headers.authorization
      seen.url = req.url
      const accept = createHash('sha1')
        .update(String(req.headers['sec-websocket-key']) + GUID)
        .digest('base64')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      socket.write(textFrame(READY(['o/r'])))
      socket.write(textFrame(DELIVERY('g-1', 'o/r')))
      socket.end(Buffer.from([0x88, 0x02, 0x11, 0x31]))
    })
    await new Promise<void>((resolve) => void server?.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const events: string[] = []
    const logs: string[] = []
    const source = createRelaySource({ url: `http://127.0.0.1:${port}`, session: 'sess-real', log: (m) => logs.push(m), renew: async () => null })
    const stop = source.connect({
      connected: (repos) => void events.push(`connected ${repos.join(',')}`),
      delivery: ({ id, repo }) => void events.push(`delivery ${id} ${repo}`),
    })
    try {
      // docketship#5123: the second empty set carries the failed renewal as the reason.
      await vi.waitFor(() => expect(events).toEqual(['connected o/r', 'delivery g-1 o/r', 'connected ', 'connected ']))
      expect(seen).toEqual({ authorization: 'Bearer sess-real', url: '/bridge' })
      expect(logs.filter((line) => !line.startsWith('relay: delivery '))).toEqual(['relay: closed with code 4401 (GitHub no longer accepts the session); renewing the session', 'relay: could not renew the session; run relay-login, then restart serve'])
    } finally {
      stop()
    }
  })

  it('reads a 401 on the upgrade as a close with no ready, asks with a plain GET, and stops with a message to run relay-login', async () => {
    const plain: Array<{ authorization?: string; upgrade?: string }> = []
    server = createServer((req, res) => {
      plain.push({ authorization: req.headers.authorization, upgrade: req.headers.upgrade })
      res.statusCode = 401
      res.end()
    })
    server.on('upgrade', (_req, socket) => {
      open.push(socket)
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
    })
    await new Promise<void>((resolve) => void server?.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const logs: string[] = []
    const source = createRelaySource({ url: `http://127.0.0.1:${port}`, session: 'sess-bad', log: (m) => logs.push(m), renew: async () => null })
    const stop = source.connect({ connected: () => undefined, delivery: () => undefined })
    try {
      await vi.waitFor(() => expect(logs).toHaveLength(3))
      expect(logs).toEqual(['relay: closed with code 1006; reconnecting in 1 s', 'relay: relay rejected the session; renewing the session', 'relay: could not renew the session; run relay-login, then restart serve'])
      expect(plain).toEqual([{ authorization: 'Bearer sess-bad', upgrade: undefined }])
    } finally {
      stop()
    }
  })
  it('logs each delivery with its id, repo and arrival time, so a push check reads from the bridge log', async () => {
    const { start, last, logs, settle } = harness()
    const stop = start()
    try {
      await settle()
      last().receive(READY(['o/r']))
      last().receive(DELIVERY('d1', 'o/r'))
      expect(logs).toContain('relay: delivery d1 o/r at 1970-01-01T00:16:40.000Z')
    } finally {
      stop()
    }
  })
})
