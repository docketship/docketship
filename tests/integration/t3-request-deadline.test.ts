// #860: a sleeping host accepts or half-holds TCP and never answers. Every T3 request carries a deadline that aborts the underlying request.
import { createServer, type Server } from 'node:http'
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net'
import { describe, expect, it } from 'vitest'
import { createT3Client } from '../../src/t3/client.js'
import { closeAfterTest } from '../helpers/close-after-test.js'

// The deadline under test; 200 ms keeps every assertion (each allows 5 s) and still lands on an activeTimeout tick boundary.
const TIMEOUT_MS = 200
interface Stand {
  baseUrl: string
  /** Resolves when the client side of a connection closed (the request was aborted). */
  clientClosed: Promise<void>
}

/** Accepts the TCP connection and never writes. */
async function silent(): Promise<Stand> {
  const sockets: Socket[] = []
  let closed!: () => void
  const clientClosed = new Promise<void>((resolve) => (closed = resolve))
  const server = createNetServer((socket) => {
    sockets.push(socket)
    // #1006: a socket nobody reads never sees the client's FIN, which waits behind the unread request bytes, so it never emits `close`.
    socket.resume()
    // The request's connection is the first one. Node 22 and 24 open a second, empty connection after the abort, and its close must not stand in for the request's.
    if (sockets.length === 1) socket.on('close', closed)
    socket.on('error', () => undefined)
  })
  closeAfterTest(() => {
    sockets.forEach((s) => s.destroy())
    server.close()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, clientClosed }
}

/** Sends 200 and a first chunk, then never ends the body. `onUpgrade` decides what a `/ws` upgrade gets (default: held open, never answered). */
async function halfBody(): Promise<Stand> {
  let closed!: () => void
  const clientClosed = new Promise<void>((resolve) => (closed = resolve))
  const server: Server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write('{"threads":[')
  })
  // Listen on the connection, not the request: under load the deadline can fire before the server parsed the request line, and a close then goes unseen.
  server.on('connection', (socket) => {
    socket.on('close', closed)
    socket.on('error', () => undefined)
  })
  closeAfterTest(() => {
    server.closeAllConnections()
    server.close()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, clientClosed }
}

/** Answers the websocket ticket, then accepts the `/ws` upgrade connection and never completes the handshake. */
async function ticketThenSilentSocket(): Promise<Stand> {
  let closed!: () => void
  const clientClosed = new Promise<void>((resolve) => (closed = resolve))
  const server: Server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end('{"ticket":"t"}')
  })
  server.on('upgrade', (req) => {
    req.socket.on('close', closed)
    req.socket.on('error', () => undefined)
  })
  closeAfterTest(() => {
    server.closeAllConnections()
    server.close()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, clientClosed }
}

const client = (baseUrl: string) => createT3Client({ baseUrl, token: 'tok', requestTimeoutMs: TIMEOUT_MS })
const abortedWithin = (stand: Stand): Promise<void> => Promise.race([stand.clientClosed, new Promise<void>((_, reject) => setTimeout(() => reject(new Error('the connection stayed open')), 10_000))])

// A loaded machine (load average 90 in the pre-push hook) delays the close by seconds; a socket left open still fails at 10 s.
// A request that ignored the 200 ms deadline would run to the 30 s default (T3_REQUEST_TIMEOUT_MS), past this describe's 20 s timeout, so the timeout fails it; no wall-clock bound sits between them.
describe('the deadline on every T3 request (#860)', { timeout: 20_000 }, () => {
  it('aborts a GET on the main thread to a host that accepts the connection and never answers', async () => {
    const stand = await silent()
    await expect(client(stand.baseUrl).environment()).rejects.toMatchObject({ outcome: 'unreachable' })
    await abortedWithin(stand)
  })

  it('aborts the body read of a GET on the main thread when the headers arrive and the body never ends', async () => {
    const stand = await halfBody()
    await expect(client(stand.baseUrl).environment()).rejects.toBeInstanceOf(Error)
    await abortedWithin(stand)
  })

  it('aborts the off-thread shell GET to a host that accepts the connection and never answers', async () => {
    const stand = await silent()
    await expect(client(stand.baseUrl).threadShell!()).rejects.toMatchObject({ outcome: 'unreachable' })
    await abortedWithin(stand)
  })

  it('aborts the off-thread shell GET when the headers arrive and the body never ends', async () => {
    const stand = await halfBody()
    await expect(client(stand.baseUrl).threadShell!()).rejects.toMatchObject({ outcome: 'unreachable' })
    await abortedWithin(stand)
  })

  it('aborts the RPC websocket ticket request to a host that never answers', async () => {
    const stand = await silent()
    await expect(client(stand.baseUrl).listScheduledTasks!()).rejects.toMatchObject({ outcome: 'unreachable' })
    await abortedWithin(stand)
  })

  // undici's `WebSocket.close()` on a connection still in its handshake leaves the TCP connection open (probed with node 24.11), so this asserts the call ends, not that the peer saw a close.
  it('ends an RPC call whose websocket handshake never completes, on the deadline', async () => {
    const stand = await ticketThenSilentSocket()
    await expect(client(stand.baseUrl).listScheduledTasks!()).rejects.toThrow(/no answer within/)
  })
})
