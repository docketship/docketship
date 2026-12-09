// #5549: a browser whose cookie jar for the hub's hostname is large (cookies are keyed by host, so every port of one tailnet name shares them) must still get the sign-in page.
import type { Server } from 'node:http'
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
