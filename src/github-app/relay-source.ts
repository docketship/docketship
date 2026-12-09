// LIVE-7 (#138): reqts/live-7-relay.md "Bridge side". The hosted relay holds the shared App's webhook URL and streams
// each delivery to a bridge over a WebSocket at <relay>/bridge, authorized by the session `relay-login` saved. A
// `ready` frame carries the repos the signed-in GitHub user may see (`sink.connected`); a `delivery` frame becomes
// `sink.delivery({ id, repo })`, with `pr` when the frame names one pull request. A closed socket reconnects with
// `?after=<last delivery id>` so the relay replays what the bridge missed; a bridge that has seen no delivery adopts
// the `head` of the first `ready` as that id.

import { z } from 'zod'
import { ports } from '../ports/index.js'
import { realClock, type Clock } from '../producer/runtime/clock.js'
import type { DeliverySink, DeliverySource } from '../producer/runtime/deliveries.js'

import { errorMessage } from '../util/errors.js'
/** The relay closes the socket with this code when GitHub no longer accepts the session's tokens. */
const CLOSE_UNAUTHORIZED = 4401
/** The relay closes the socket with this code when the user's repo set may have changed; the bridge reconnects at once. */
const CLOSE_REPOS_CHANGED = 4000
/** The code for a connection that failed or dropped without a close frame. */
const CLOSE_ABNORMAL = 1006
const HTTP_UNAUTHORIZED = 401
const PROBE_TIMEOUT_MS = 10_000
const PING_MS = 30_000
const PONG_TIMEOUT_MS = 10_000
const BACKOFF_START_MS = 1000
const BACKOFF_MAX_MS = 60_000

/** The few WebSocket calls the source makes, so a test drives it without a network. */
export interface RelaySocket {
  send(data: string): void
  close(): void
  onMessage(fn: (data: unknown) => void): void
  /** `code` is the WebSocket close code; 1006 when the connection failed or dropped without one. */
  onClose(fn: (code: number) => void): void
}
export type RelaySocketFactory = (url: string, headers: Record<string, string>) => RelaySocket

export interface RelaySourceOptions {
  /** The relay's base URL, `https://...`; the socket is `wss://.../bridge`. */
  url: string
  /** The session `POST /session` returned. */
  session: string
  log: (message: string) => void
  /** Defaults to the real clock; a test drives the ping, pong and reconnect timers by hand. */
  clock?: Clock
  /** Defaults to Node's global `WebSocket`, which sends `headers` on the upgrade request. */
  socket?: RelaySocketFactory
  /** Defaults to the GitHub port's `fetch`; asks the relay why a connect failed (see `probeSession`). */
  fetch?: typeof fetch
  /**
   * LIVE-7 (#138): trades the bridge's own GitHub user token for a fresh session when the relay rejects this one
   * (close code 4401), because the bridge holds the only copy of that token's single-use refresh token. `null` when it
   * cannot; the source then stops and asks for `relay-login`.
   */
  renew: () => Promise<string | null>
}

export const FrameSchema = z.discriminatedUnion('type', [
  // `resumed` and `head` are optional so a relay older than this bridge still connects.
  z.object({ type: z.literal('ready'), repos: z.array(z.string()), resumed: z.boolean().optional(), head: z.string().nullable().optional() }),
  // `pr` is absent when the delivery names no single PR. A `pr` that is not a positive integer reads as absent, so the repo refreshes whole.
  z.object({
    type: z.literal('delivery'),
    id: z.string().min(1),
    repo: z.string().min(1),
    pr: z.number().int().positive().optional().catch(undefined),
    // #312: a relay that forwards the issue the payload names; an older relay sends neither, and the repo is read whole.
    issue: z.number().int().positive().optional().catch(undefined),
    updatedAt: z.string().optional().catch(undefined),
    // #1124: the event and the state patch the relay captured; an older relay sends neither.
    event: z.string().optional(),
    state: z.unknown().optional(),
    // STL-10b: who acted; an older relay sends none, and a malformed one reads as absent.
    sender: z.object({ login: z.string().min(1), type: z.string() }).optional().catch(undefined),
  }),
])

const nodeSocket: RelaySocketFactory = (url, headers) => {
  // The default `lib` types `WebSocket` as the browser's, which has no init argument; Node's takes `{ headers }`.
  const ws: WebSocket = Reflect.construct(WebSocket, [url, { headers }])
  return {
    send: (data) => ws.send(data),
    close: () => ws.close(),
    onMessage: (fn) => ws.addEventListener('message', (event) => fn(event.data)),
    onClose: (fn) => {
      // Node 22 (undici 6.22) fires `error` and never `close` when the upgrade gets a non-101 reply; Node 24 fires `error`,
      // then `close` 1006. The first of the two reports the end of the socket, once.
      let reported = false
      const report = (code: number): void => {
        if (reported) return
        reported = true
        fn(code)
      }
      ws.addEventListener('error', () => report(CLOSE_ABNORMAL))
      ws.addEventListener('close', (event) => report(event.code))
    },
  }
}

function httpBridgeUrl(base: string): URL {
  const url = new URL(base)
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/bridge`
  return url
}

function bridgeUrl(base: string, after: string | undefined): string {
  const url = httpBridgeUrl(base)
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
  if (after !== undefined) url.searchParams.set('after', after)
  return url.href
}

export function createRelaySource(opts: RelaySourceOptions): DeliverySource {
  const clock = opts.clock ?? realClock
  const openSocket = opts.socket ?? nodeSocket
  const doFetch = opts.fetch ?? ports().github.fetch
  return {
    connect(sink: DeliverySink) {
      let stopped = false
      /** The session the next connect sends; a renew replaces it. */
      let session = opts.session
      /** True while `opts.renew` runs, so a second 4401 or 401 cannot start a second renew. */
      let renewing = false
      let lastId: string | undefined
      /** The `after` the current socket was opened with; cleared by its `ready`. */
      let sentAfter: string | undefined
      /** Counts `ready` frames, so a late answer from `probeSession` can tell whether the session has worked since. */
      let readies = 0
      /** Reconnects since the last `ready`; the wait is `BACKOFF_START_MS` doubled that many times, capped. */
      let failures = 0
      let socket: RelaySocket | null = null
      /** True from a `ready` until the sink is told `[]`. */
      let covering = false
      let cancelReconnect: (() => void) | null = null
      let cancelPing: (() => void) | null = null
      let cancelPong: (() => void) | null = null

      const clearSocketTimers = (): void => {
        cancelPing?.()
        cancelPong?.()
        cancelPing = null
        cancelPong = null
      }

      const handleFrame = (data: unknown): void => {
        if (typeof data !== 'string') return
        if (data === 'pong') {
          cancelPong?.()
          cancelPong = null
          return
        }
        let json: unknown
        try {
          json = JSON.parse(data)
        } catch {
          opts.log('relay: ignored a frame that is not JSON')
          return
        }
        const frame = FrameSchema.safeParse(json)
        if (!frame.success) {
          opts.log('relay: ignored a frame that is not a ready or delivery message')
          return
        }
        try {
          if (frame.data.type === 'ready') {
            readies += 1
            failures = 0
            covering = true
            // The relay no longer holds the id this connect sent, so a reconnect with it would replay nothing: take the head.
            const lostAfter = sentAfter !== undefined && frame.data.resumed === false
            if (lostAfter) {
              opts.log(`relay: the relay no longer holds delivery ${sentAfter}; covered repos refresh on their 10-minute re-check`)
            }
            sentAfter = undefined
            if ((lastId === undefined || lostAfter) && frame.data.head != null) lastId = frame.data.head
            sink.connected(frame.data.repos)
          } else {
            lastId = frame.data.id
            const { id, repo, pr, issue, updatedAt, event, state, sender } = frame.data
            opts.log(`relay: delivery ${id} ${repo} at ${new Date(clock.now()).toISOString()}`)
            sink.delivery({ id, repo, ...(pr === undefined ? {} : { pr }), ...(issue === undefined ? {} : { issue }), ...(updatedAt === undefined ? {} : { updatedAt }), ...(event === undefined ? {} : { event }), ...(state === undefined ? {} : { state }), ...(sender === undefined ? {} : { sender }) })
          }
        } catch (err) {
          opts.log(`relay: the sink failed on a ${frame.data.type} frame (${errorMessage(err)})`)
        }
      }

      /** Resolves to the wait, in milliseconds, before the reconnect. */
      const scheduleReconnect = (): number => {
        const wait = Math.min(BACKOFF_START_MS * 2 ** failures, BACKOFF_MAX_MS)
        failures += 1
        const cancel = clock.setTimeout(() => {
          if (cancelReconnect === cancel) cancelReconnect = null
          open()
        }, wait)
        cancelReconnect = cancel
        return wait
      }

      /** Drops the pending reconnect and the open socket. */
      const quiet = (): void => {
        cancelReconnect?.()
        cancelReconnect = null
        clearSocketTimers()
        const which = socket
        socket = null
        try {
          which?.close()
        } catch {
          // Already closed.
        }
      }

      const shutdown = (): void => {
        stopped = true
        quiet()
      }

      /** Tells the sink the source covers nothing, and why. */
      const disconnected = (reason: string): void => {
        try {
          sink.connected([], { reason })
        } catch (err) {
          opts.log(`relay: the sink failed on disconnect (${errorMessage(err)})`)
        }
      }

      /** A renewal that failed leaves no way to reconnect: logs why, stops the source and tells the sink. */
      const giveUp = (why: string): void => {
        opts.log(`relay: ${why}`)
        shutdown()
        disconnected(why)
      }

      /**
       * LIVE-7 (#138): the bridge refreshes its own token and trades it for a new session instead of asking for a hand
       * login. `reason` opens each log line; a failed renew stops the source.
       */
      const renewSession = (reason: string): void => {
        renewing = true
        opts.log(`relay: ${reason}; renewing the session`)
        void opts.renew().then(
          (next) => {
            renewing = false
            if (stopped) return
            if (next === null) {
              giveUp('could not renew the session; run relay-login, then restart serve')
              return
            }
            session = next
            opts.log('relay: renewed the session; reconnecting')
            quiet()
            open()
          },
          (err) => {
            renewing = false
            if (stopped) return
            giveUp(`could not renew the session (${errorMessage(err)}); run relay-login, then restart serve`)
          },
        )
      }

      /**
       * Node reports a refused upgrade (a 401 for a bad session, a 502 while GitHub is down) as close code 1006, so a
       * close before any `ready` does not say why. One plain GET of `/bridge` does: the relay answers 401 to a bad
       * session and 426 to a good one. The reconnect is already scheduled, so any other answer, or none, changes nothing.
       */
      const probeSession = async (): Promise<void> => {
        const readiesAtClose = readies
        let status: number
        try {
          const res = await doFetch(httpBridgeUrl(opts.url).href, {
            headers: { Authorization: `Bearer ${session}` },
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
          })
          void res.body?.cancel().catch(() => undefined)
          status = res.status
        } catch {
          return
        }
        if (status !== HTTP_UNAUTHORIZED || stopped || renewing || readies !== readiesAtClose) return
        // #1563: the relay keeps five sessions per user and forgets the oldest, so a 401 here is renewed like a 4401.
        return renewSession('relay rejected the session')
      }

      /** Runs once per socket: its close event, or a missing pong, whichever comes first. */
      const closed = (which: RelaySocket, code: number): void => {
        if (socket !== which) return
        socket = null
        clearSocketTimers()
        const hadReady = covering
        covering = false
        const why = code === CLOSE_UNAUTHORIZED ? `closed with code ${code} (GitHub no longer accepts the session)` : `closed with code ${code}`
        disconnected(why)
        if (code === CLOSE_UNAUTHORIZED) {
          // The relay's stored GitHub token expired and it holds no refresh token (the bridge keeps the only copy), so
          // the bridge refreshes its own token and trades it for a new session instead of asking for a hand login.
          if (renewing) {
            opts.log(`relay: ${why}; run relay-login, then restart serve`)
            return
          }
          renewSession(why)
          return
        }
        // A 4000 before any `ready` takes the backoff, so a relay that sends it on connect cannot spin the bridge.
        if (code === CLOSE_REPOS_CHANGED && hadReady) {
          opts.log(`relay: closed with code ${code}; reconnecting now`)
          open()
          return
        }
        opts.log(`relay: closed with code ${code}; reconnecting in ${scheduleReconnect() / 1000} s`)
        if (!hadReady) void probeSession()
      }

      const armPing = (which: RelaySocket): void => {
        cancelPing = clock.setTimeout(() => {
          if (socket !== which) return
          armPing(which)
          try {
            which.send('ping')
          } catch (err) {
            opts.log(`relay: cannot send a ping (${errorMessage(err)})`)
          }
          cancelPong?.()
          cancelPong = clock.setTimeout(() => {
            cancelPong = null
            if (socket !== which) return
            try {
              which.close()
            } catch {
              // The connection is gone either way.
            }
            closed(which, CLOSE_ABNORMAL)
          }, PONG_TIMEOUT_MS)
        }, PING_MS)
      }

      const open = (): void => {
        if (stopped) return
        try {
          sentAfter = lastId
          const which = openSocket(bridgeUrl(opts.url, lastId), { Authorization: `Bearer ${session}` })
          socket = which
          which.onMessage((data) => {
            if (socket === which) handleFrame(data)
          })
          which.onClose((code) => closed(which, code))
          armPing(which)
        } catch (err) {
          const why = `cannot open the socket (${errorMessage(err)})`
          opts.log(`relay: ${why}`)
          disconnected(why)
          socket = null
          scheduleReconnect()
        }
      }
      open()

      return () => {
        if (stopped) return
        shutdown()
        if (covering) {
          covering = false
          sink.connected([], { reason: 'the relay client was stopped' })
        }
      }
    },
  }
}
