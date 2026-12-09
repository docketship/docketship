// The page's press path (src/page/api.ts act) logs `press` and `press-result` under one request id, and sends that id as X-Request-Id.
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'

const sentry = vi.hoisted(() => ({ addBreadcrumb: vi.fn(), captureMessage: vi.fn(), logger: { info: vi.fn() } }))
vi.mock('@sentry/react', () => sentry)

const servers: Server[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections() })))
})

async function pageApi(status: number, body: unknown) {
  const seen: IncomingHttpHeaders[] = []
  const server = createServer((req, res) => {
    seen.push(req.headers)
    req.resume()
    req.on('end', () => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  vi.stubGlobal('document', { getElementById: () => ({ textContent: JSON.stringify({ url: base, token: 'test-token' }) }) })
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
  vi.resetModules()
  const log = await import('../../src/page/picker-log.js')
  log.installFetchLog()
  const { api } = await import('../../src/page/api.js')
  return { api, log, seen }
}

describe('a row press', () => {
  it('logs press and press-result with one requestId and sends it as X-Request-Id', async () => {
    const { api, log, seen } = await pageApi(200, { key: 'k' })
    await api.act('story:acme/app#7', 'snooze', undefined)
    const entries = log.pickerLog()
    const press = entries.find((e) => e.name === 'press')
    const result = entries.find((e) => e.name === 'press-result')
    expect(press?.fields).toMatchObject({ op: 'snooze', key: 'story:acme/app#7' })
    const requestId = press?.fields.requestId
    expect(typeof requestId).toBe('string')
    expect(result?.fields).toMatchObject({ requestId, ok: true, status: 200 })
    expect(seen[0]?.['x-request-id']).toBe(requestId)
    expect(entries.find((e) => e.name === 'request')?.fields).toMatchObject({ method: 'POST', requestId, status: 200 })
  })

  it('logs press-failed for a refusal and request-failed when the connection drops', async () => {
    const refused = await pageApi(409, { message: 'already started' })
    await refused.api.act('k', 'start', undefined)
    expect(refused.log.pickerLog().map((e) => e.name)).toContain('press-failed')
    expect(sentry.captureMessage).toHaveBeenCalledWith('press-failed', expect.anything())
    const dropped = await pageApi(200, {})
    for (const s of servers) s.closeAllConnections()
    servers.forEach((s) => s.close())
    await dropped.api.act('k', 'start', undefined)
    expect(dropped.log.pickerLog().map((e) => e.name)).toContain('request-failed')
  })
})
