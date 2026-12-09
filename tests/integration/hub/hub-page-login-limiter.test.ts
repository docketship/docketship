// The login limiter counts failures per client address. `X-Forwarded-For` names the viewer only when a loopback proxy wrote it, and the table of counted addresses has a fixed size.
import type { IncomingMessage } from 'node:http'
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/index.ts'
import { clientKey } from '../../../packages/hub/src/page.ts'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'hub-secret-token-for-tests'

const servers: Server[] = []
afterAll(() => Promise.all(servers.map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections() }))))

const requestFrom = (remoteAddress: string | undefined, forwardedFor?: string | string[]): IncomingMessage =>
  ({ socket: { remoteAddress }, headers: forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor } }) as unknown as IncomingMessage

describe('clientKey', () => {
  it.each(['127.0.0.1', '::1', '::ffff:127.0.0.1'])('reads the last X-Forwarded-For hop from a loopback peer (%s)', (peer) => {
    expect(clientKey(requestFrom(peer, '198.51.100.1, 203.0.113.7'))).toBe('203.0.113.7')
  })

  it('joins repeated X-Forwarded-For headers before it takes the last hop', () => {
    expect(clientKey(requestFrom('127.0.0.1', ['198.51.100.1', '203.0.113.7']))).toBe('203.0.113.7')
  })

  it('keys a loopback peer with no X-Forwarded-For by the peer itself', () => {
    expect(clientKey(requestFrom('127.0.0.1'))).toBe('127.0.0.1')
  })

  it('ignores X-Forwarded-For from a peer that is not loopback', () => {
    expect(clientKey(requestFrom('203.0.113.9', '198.51.100.1'))).toBe('203.0.113.9')
    expect(clientKey(requestFrom('192.0.2.7', '198.51.100.1'))).toBe('192.0.2.7')
  })

  it('answers unknown for a socket with no address and no trusted header', () => {
    expect(clientKey(requestFrom(undefined, '198.51.100.1'))).toBe('unknown')
  })
})

describe('the table of counted login failures', () => {
  const start = async (): Promise<string> => {
    const app = createHubApp({ token: TOKEN, version: '1', page: { script: async () => '', style: async () => '', buildId: 'b' } })
    const { server, base } = await listenHub(app)
    servers.push(server)
    return base
  }
  const wrongFrom = (base: string, address: string): Promise<Response> =>
    fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base, 'x-forwarded-for': address }, body: new URLSearchParams({ password: 'wrong' }) })

  const flood = async (base: string, prefix: string): Promise<void> => {
    for (let i = 0; i < 1000; i += 25) {
      await Promise.all(Array.from({ length: 25 }, (_, j) => wrongFrom(base, `${prefix}.${Math.floor((i + j) / 250)}.${(i + j) % 250}`)))
    }
  }

  it('drops the oldest address once 1000 are tracked, so a flood of new addresses cannot grow it', async () => {
    const base = await start()
    for (let i = 0; i < 10; i++) expect((await wrongFrom(base, '198.51.100.1')).status).toBe(401)
    expect((await wrongFrom(base, '198.51.100.1')).status).toBe(429)
    await flood(base, '10.1')
    // The first address is the oldest entry and has been evicted: it counts from zero again.
    expect((await wrongFrom(base, '198.51.100.1')).status).toBe(401)
  }, 60_000)

  it('keeps a recent address blocked while older ones are evicted', async () => {
    const base = await start()
    await flood(base, '10.2')
    for (let i = 0; i < 10; i++) await wrongFrom(base, '198.51.100.2')
    expect((await wrongFrom(base, '198.51.100.2')).status).toBe(429)
  }, 60_000)
})
