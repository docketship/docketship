// #5549: a browser whose cookie jar for the hub's hostname is large (cookies are keyed by host, so every port of one tailnet name shares them) must still get the sign-in page.
import type { Server } from 'node:http'
import { connect } from 'node:net'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/index.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const servers: Server[] = []
afterAll(() => Promise.all(servers.map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections() }))))

const start = async () => {
  const app = createHubApp({ token: 'hub-secret-token-for-tests', version: '1', stateStore: createMemoryStateStore(), page: { script: async () => '', style: async () => '', buildId: 'b' } })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return base
}

/** One `Cookie` header of `bytes` bytes, from cookies other services on the same host set. */
const cookieOf = (bytes: number): string => `junk=${'a'.repeat(bytes)}`

/** Sends `raw` over a plain socket (no HTTP client that would refuse or reshape it) and returns every byte the hub writes before it closes the socket. */
const rawExchange = (base: string, raw: string): Promise<{ text: string; closed: boolean }> =>
  new Promise((resolve, reject) => {
    const { port, hostname } = new URL(base)
    const socket = connect({ port: Number(port), host: hostname })
    const chunks: Buffer[] = []
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.on('error', () => undefined) // the hub may reset the connection after it answers while the client still sends
    socket.on('close', () => resolve({ text: Buffer.concat(chunks).toString('utf8'), closed: true }))
    socket.on('connect', () => socket.write(raw))
    setTimeout(() => { socket.destroy(); reject(new Error('the hub did not close the socket within 10 s')) }, 10_000).unref()
  })

describe('oversized Cookie header (#5549)', () => {
  it('answers a 16,200-byte cookie with the sign-in page', async () => {
    const res = await fetch(`${await start()}/`, { headers: { cookie: cookieOf(16_200) } })
    expect(res.status).toBe(401)
    expect(await res.text()).toContain('Sign in')
  })

  it('answers a 100,000-byte cookie with the sign-in page, not an empty 431', async () => {
    const res = await fetch(`${await start()}/`, { headers: { cookie: cookieOf(100_000) } })
    expect(res.status).toBe(401)
    expect(await res.text()).toContain('Sign in')
  })
})

describe('Cookie header past the hub limit (docketship#109)', () => {
  it('answers a 300,000-byte cookie with an HTML 431 that says how to clear the cookies, then closes the socket', async () => {
    const base = await start()
    const { text, closed } = await rawExchange(base, `GET / HTTP/1.1\r\nHost: hub.example\r\nCookie: ${cookieOf(300_000)}\r\n\r\n`)
    const [head = '', body = ''] = text.split('\r\n\r\n')
    expect(head.split('\r\n')[0]).toBe('HTTP/1.1 431 Request Header Fields Too Large')
    expect(head.toLowerCase()).toContain('content-type: text/html; charset=utf-8')
    expect(body).toContain('too many cookies for this hostname')
    expect(body).toContain('Chrome')
    expect(body).toContain('Safari')
    expect(closed).toBe(true)
  })

  it('still answers a malformed request line with 400', async () => {
    const { text, closed } = await rawExchange(await start(), 'GARBAGE\r\n\r\n')
    expect(text.split('\r\n')[0]).toBe('HTTP/1.1 400 Bad Request')
    expect(closed).toBe(true)
  })
})
