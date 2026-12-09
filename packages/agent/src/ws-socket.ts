import { WebSocket } from 'ws'
import type { SocketFactory } from './agent.js'

/** How often the same socket error is logged again; the agent reconnects every few seconds while the hub is unreachable. */
const ERROR_LOG_WINDOW_MS = 5 * 60_000

/**
 * The production socket: one `ws` client per connection. With a `token` the handshake carries `Authorization: Bearer <token>`.
 * A socket error (an unresolvable hub name, a refused connection, a TLS failure) goes to `log`, once per distinct message per window,
 * so a hub the agent cannot reach shows in the agent log. `close` follows the error, and the agent reconnects from there.
 */
export const createWsSocketFactory = (token?: string, log?: (line: string) => void, options: { now?: () => number; windowMs?: number } = {}): SocketFactory => {
  const now = options.now ?? (() => performance.timeOrigin + performance.now())
  const windowMs = options.windowMs ?? ERROR_LOG_WINDOW_MS
  let last: { message: string; at: number } | null = null
  const logError = (error: Error): void => {
    if (log === undefined) return
    const at = now()
    if (last !== null && last.message === error.message && at - last.at < windowMs) return
    last = { message: error.message, at }
    log(`hub socket error: ${error.message}`)
  }
  return (url, handlers) => {
    const socket = new WebSocket(url, token === undefined ? {} : { headers: { Authorization: `Bearer ${token}` } })
    socket.on('open', () => handlers.onOpen())
    socket.on('message', (data) => handlers.onMessage(data.toString()))
    socket.on('close', () => handlers.onClose())
    socket.on('error', logError)
    return { send: (data) => socket.send(data), close: () => socket.close() }
  }
}

/** A socket factory that sends no credentials. */
export const wsSocketFactory: SocketFactory = createWsSocketFactory()
