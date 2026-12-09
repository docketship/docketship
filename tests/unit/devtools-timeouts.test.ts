import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createPorts, type Ports } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import {
  CONNECT_TIMEOUT_MS,
  DISCOVER_TIMEOUT_MS,
  devtoolsFetchJson,
  socketOpened,
  type SocketLike,
} from '../../src/t3/devtools.js'

let server: Server | undefined

// #1069: this file fetches from a real server on loopback through the T3 app port, which the test ports reject.
let testPorts: Ports
beforeAll(() => {
  testPorts = installPorts(createPorts())
})
afterAll(() => {
  installPorts(testPorts)
})

async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  server = createServer(handler)
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server?.address() as AddressInfo).port}/json/list`
}

afterEach(async () => {
  server?.closeAllConnections()
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  server = undefined
})

function block(ms: number): void {
  const stop = Date.now() + ms
  while (Date.now() < stop) {
    /* spin */
  }
}

describe('devtoolsFetchJson', () => {
  it('names the discover and connect timeouts as constants', () => {
    expect(DISCOVER_TIMEOUT_MS).toBe(2000)
    expect(CONNECT_TIMEOUT_MS).toBe(3000)
  })

  it('still resolves when the event loop was blocked longer than the timeout while the request was in flight', async () => {
    const url = await listen((_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end('[{"type":"page"}]')
    })
    // The timeout is 200 ms and the loop is blocked for 300 ms: a wall-clock deadline would fire at the block's end, before the queued response continuation runs, and abort.
    const pending = devtoolsFetchJson(url, 200)
    block(300)
    await expect(pending).resolves.toEqual([{ type: 'page' }])
  })

  it('rejects with the elapsed time when the port never answers', async () => {
    const url = await listen(() => {})
    await expect(devtoolsFetchJson(url, 200)).rejects.toThrow(/timed out after \d+ ms/)
  })
})

describe('socketOpened', () => {
  it('rejects with the elapsed time when the socket never opens', async () => {
    const socket: SocketLike = { send() {}, close() {}, addEventListener() {} }
    await expect(socketOpened(socket, 200)).rejects.toThrow(/websocket open timed out after \d+ ms/)
  })
})
