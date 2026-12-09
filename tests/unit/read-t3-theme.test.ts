import { describe, expect, it, vi } from 'vitest'
import type { SocketLike } from '../../src/t3/devtools.js'
import { readT3Theme, type ReadThemeDeps } from '../../src/t3/read-theme.js'

const WS_URL = 'ws://127.0.0.1:9333/devtools/page/MAIN'
const targets = [
  { type: 'page', url: 'http://127.0.0.1:3773/panel', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/PANEL' },
  { type: 'page', url: 't3code://app/index.html#/', webSocketDebuggerUrl: WS_URL },
]

type Reply = (message: { id: number; method: string; params?: { expression?: string } }) => unknown

class FakeSocket implements SocketLike {
  static reply: Reply
  static sent: { url: string; message: { id: number; method: string; params?: { expression?: string } } }[] = []
  private readonly listeners = new Map<string, ((event: { data?: unknown }) => void)[]>()
  closed = false
  constructor(readonly url: string) {
    queueMicrotask(() => this.emit('open', {}))
  }
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  send(data: string): void {
    const message = JSON.parse(data)
    FakeSocket.sent.push({ url: this.url, message })
    const reply = FakeSocket.reply(message)
    queueMicrotask(() => this.emit('message', { data: JSON.stringify(reply) }))
  }
  close(): void {
    this.closed = true
  }
  private emit(type: string, event: { data?: unknown }): void {
    for (const l of this.listeners.get(type) ?? []) l(event)
  }
}

const evaluates = (value: unknown): Reply => (m) => ({ id: m.id, result: { result: { type: typeof value, value } } })

function deps(reply: Reply, over: Partial<ReadThemeDeps> = {}) {
  FakeSocket.sent = []
  FakeSocket.reply = reply
  const log = vi.fn((_message: string) => {})
  const d: ReadThemeDeps = {
    port: 9333,
    fetchJson: async (url: string) => {
      expect(url).toBe('http://127.0.0.1:9333/json/list')
      return targets
    },
    openSocket: (url) => new FakeSocket(url),
    log,
    ...over,
  }
  return { d, log }
}

describe('readT3Theme', () => {
  it('evaluates html[data-theme-id] on the main window and returns it', async () => {
    const { d } = deps(evaluates('ocean'))
    expect(await readT3Theme(d)).toBe('ocean')
    expect(FakeSocket.sent).toEqual([
      {
        url: WS_URL,
        message: { id: 1, method: 'Runtime.evaluate', params: { expression: 'document.documentElement.dataset.themeId', returnByValue: true } },
      },
    ])
  })

  it('closes the socket after reading', async () => {
    let socket: FakeSocket | undefined
    const { d } = deps(evaluates('grove'), { openSocket: (url) => (socket = new FakeSocket(url)) })
    await readT3Theme(d)
    expect(socket?.closed).toBe(true)
  })

  it('answers null and logs the discover stage when the DevTools port is closed', async () => {
    const { d, log } = deps(evaluates('ocean'), {
      fetchJson: async () => {
        throw new Error('ECONNREFUSED')
      },
    })
    expect(await readT3Theme(d)).toBeNull()
    expect(FakeSocket.sent).toEqual([])
    expect(log).toHaveBeenCalledWith(expect.stringContaining('discover'))
  })

  it('answers null when the evaluate throws in the page', async () => {
    const { d, log } = deps((m) => ({ id: m.id, result: { exceptionDetails: { text: 'boom' } } }))
    expect(await readT3Theme(d)).toBeNull()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('evaluate'))
  })

  it('answers null when the websocket cannot open', async () => {
    const failing: SocketLike = {
      send: () => {},
      close: () => {},
      addEventListener: (type, listener) => {
        if (type === 'error') queueMicrotask(() => listener({}))
      },
    }
    const { d, log } = deps(evaluates('ocean'), { openSocket: () => failing })
    expect(await readT3Theme(d)).toBeNull()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('connect'))
  })

  it.each([undefined, null, '', 42, { id: 'ocean' }])('answers null when T3 reports %j instead of a theme id', async (value) => {
    const { d } = deps(evaluates(value))
    expect(await readT3Theme(d)).toBeNull()
  })
})
