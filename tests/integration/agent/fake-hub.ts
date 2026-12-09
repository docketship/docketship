// A hub stand-in for the agent tests: a WebSocket server on a loopback port that records every message an agent sends.
import { WebSocketServer, type WebSocket } from 'ws'
import { AgentToHubSchema, type AgentToHubMessage, type HubToAgentMessage } from '@docketship/contracts'

export interface FakeHub {
  url: string
  received: AgentToHubMessage[]
  /** Resolves with the first message from index `from` on that satisfies `match`; rejects after 5 s. */
  waitFor(match: (m: AgentToHubMessage) => boolean, from?: number): Promise<AgentToHubMessage>
  send(message: HubToAgentMessage | Record<string, unknown>): void
  /** Sends `data` as it is, for a frame that is not JSON. */
  sendRaw(data: string): void
  connections(): number
  close(): Promise<void>
}

export async function startFakeHub(): Promise<FakeHub> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve) => server.once('listening', resolve))
  const address = server.address()
  if (typeof address === 'string' || address === null) throw new Error('fake hub has no port')
  const received: AgentToHubMessage[] = []
  const waiters: Array<() => void> = []
  let current: WebSocket | null = null
  let count = 0
  server.on('connection', (socket) => {
    current = socket
    count += 1
    socket.on('message', (data) => {
      received.push(AgentToHubSchema.parse(JSON.parse(data.toString())))
      for (const wake of waiters.splice(0)) wake()
    })
  })
  return {
    url: `ws://127.0.0.1:${address.port}`,
    received,
    waitFor(match, from = 0) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`fake hub: no matching message; got ${JSON.stringify(received.map((m) => m.kind))}`)), 5000)
        const check = (): void => {
          const hit = received.slice(from).find(match)
          if (hit !== undefined) {
            clearTimeout(timer)
            resolve(hit)
          } else waiters.push(check)
        }
        check()
      })
    },
    send(message) {
      current?.send(JSON.stringify(message))
    },
    sendRaw(data) {
      current?.send(data)
    },
    connections: () => count,
    close: () =>
      new Promise((resolve) => {
        for (const client of server.clients) client.terminate()
        server.close(() => resolve())
      }),
  }
}
