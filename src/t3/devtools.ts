import { z } from 'zod'
import { ports } from '../ports/index.js'
import { activeTimeout } from './active-timeout.js'

import { errorMessage } from '../util/errors.js'
/** Time the port gets to answer `/json/list`, and the websocket to open; each counts only time the event loop was running (#472). */
export const DISCOVER_TIMEOUT_MS = 2000
export const CONNECT_TIMEOUT_MS = 3000
const EVALUATE_TIMEOUT_MS = 3000

/** GET `url` and parse the JSON body. A timeout rejects with the elapsed ms in its message. */
export async function devtoolsFetchJson(url: string, timeoutMs = DISCOVER_TIMEOUT_MS): Promise<unknown> {
  const controller = new AbortController()
  const timer = activeTimeout(timeoutMs, (elapsedMs) => controller.abort(new Error(`GET ${url} timed out after ${elapsedMs} ms`)))
  try {
    return await (await ports().t3.app.fetch(url, { signal: controller.signal })).json()
  } finally {
    timer.cancel()
  }
}

export interface SocketLike {
  send(data: string): void
  close(): void
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void
}

/** The T3 DevTools port a bridge reads (the theme), with the sockets and log it reads through. */
export interface DevtoolsDeps {
  port: number
  fetchJson(url: string): Promise<unknown>
  openSocket(url: string): SocketLike
  log(message: string): void
}

const TargetsSchema = z.array(
  z.object({ type: z.string(), url: z.string(), webSocketDebuggerUrl: z.string().optional() }).loose(),
)

const CdpReplySchema = z.object({
  id: z.number(),
  error: z.object({ message: z.string().optional() }).loose().optional(),
  result: z
    .object({
      exceptionDetails: z.unknown().optional(),
      result: z.object({ value: z.unknown().optional() }).loose().optional(),
    })
    .loose()
    .optional(),
})

type CdpResult = NonNullable<z.infer<typeof CdpReplySchema>['result']>

function isLocalDebuggerUrl(wsUrl: string, port: number): boolean {
  try {
    const { host } = new URL(wsUrl)
    return host === `127.0.0.1:${port}` || host === `localhost:${port}`
  } catch {
    return false
  }
}

export function mainWindowSocketUrl(targets: unknown, port: number): string {
  const parsed = TargetsSchema.safeParse(targets)
  if (!parsed.success) throw new Error('DevTools target list has an unexpected shape')
  const main = parsed.data.find((t) => t.type === 'page' && t.url.startsWith('t3code://app/'))
  if (main === undefined) throw new Error('no t3code://app/ page among the DevTools targets')
  const wsUrl = main.webSocketDebuggerUrl
  if (wsUrl === undefined) throw new Error('main window target has no webSocketDebuggerUrl')
  if (!isLocalDebuggerUrl(wsUrl, port)) throw new Error(`main window debugger url is not local to port ${port}: ${wsUrl}`)
  return wsUrl
}

interface Pending {
  resolve(result: CdpResult): void
  reject(error: Error): void
}

export function cdpSession(socket: SocketLike): (method: string, params?: unknown) => Promise<CdpResult> {
  const waiting = new Map<number, Pending>()
  let nextId = 1
  const rejectAll = (error: Error): void => {
    for (const pending of waiting.values()) pending.reject(error)
    waiting.clear()
  }
  socket.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return
    try {
      const reply = CdpReplySchema.parse(JSON.parse(event.data))
      const pending = waiting.get(reply.id)
      if (pending === undefined) return
      waiting.delete(reply.id)
      if (reply.error !== undefined) pending.reject(new Error(reply.error.message ?? 'CDP error'))
      else if (reply.result?.exceptionDetails !== undefined) pending.reject(new Error('page threw an exception'))
      else pending.resolve(reply.result ?? {})
    } catch (error) {
      rejectAll(new Error(`unreadable CDP message: ${errorMessage(error)}`))
    }
  })
  return (method, params) =>
    new Promise<CdpResult>((resolve, reject) => {
      const id = nextId++
      const timer = activeTimeout(EVALUATE_TIMEOUT_MS, (elapsedMs) => {
        waiting.delete(id)
        reject(new Error(`${method} timed out after ${elapsedMs} ms`))
      })
      waiting.set(id, {
        resolve: (result) => {
          timer.cancel()
          resolve(result)
        },
        reject: (error) => {
          timer.cancel()
          reject(error)
        },
      })
      socket.send(JSON.stringify(params === undefined ? { id, method } : { id, method, params }))
    })
}

export function socketOpened(socket: SocketLike, timeoutMs = CONNECT_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = activeTimeout(timeoutMs, (elapsedMs) => reject(new Error(`websocket open timed out after ${elapsedMs} ms`)))
    socket.addEventListener('open', () => {
      timer.cancel()
      resolve()
    })
    socket.addEventListener('error', () => {
      timer.cancel()
      reject(new Error('websocket error'))
    })
  })
}
