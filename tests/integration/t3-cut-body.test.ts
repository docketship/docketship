// docketship#2273: the Start-route test of this file moved to tests/integration/hub/row-launch-gates.test.ts.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createT3Client } from '../../src/t3/client.js'
import { T3Error } from '../../src/t3/errors.js'

/** A T3 stand-in that sends the headers of `path` plus part of its body, then drops the socket: the cut #477 reports. */
function cutBodyServer(path: string, cutFirst = Number.POSITIVE_INFINITY): Promise<{ server: Server; baseUrl: string; hits: () => number }> {
  let hits = 0
  const server = createServer((req, res) => {
    if (req.url !== path) {
      res.writeHead(404).end()
      return
    }
    hits += 1
    if (hits > cutFirst) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ projects: [], threads: [] }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '3000000' })
    res.write('{"projects":[')
    setTimeout(() => res.socket?.destroy(), 20)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits: () => hits }))
  })
}

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))))
  vi.restoreAllMocks()
})

let stderr: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

const SHELL = '/api/orchestration/shell'

describe('a T3 response body cut mid-read (#477)', () => {
  it('retries a cut shell body twice and then raises the T3Error (#504)', async () => {
    const { server, baseUrl, hits } = await cutBodyServer(SHELL)
    servers.push(server)
    const error = await createT3Client({ baseUrl, token: 't' }).shell().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(T3Error)
    expect((error as T3Error).outcome).toBe('unreachable')
    expect(hits()).toBe(3)
  })

  it('returns the shell when a retry after two cuts is served whole (#504)', async () => {
    const { server, baseUrl, hits } = await cutBodyServer(SHELL, 2)
    servers.push(server)
    await expect(createT3Client({ baseUrl, token: 't' }).shell()).resolves.toEqual({ projects: [], threads: [] })
    expect(hits()).toBe(3)
    expect(stderr).toHaveBeenCalledTimes(2)
  })

  it('raises a T3Error with outcome unreachable that names the T3 path', async () => {
    const { server, baseUrl } = await cutBodyServer(SHELL)
    servers.push(server)
    const error = await createT3Client({ baseUrl, token: 't' }).shell().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(T3Error)
    expect((error as T3Error).outcome).toBe('unreachable')
    expect((error as T3Error).message).toContain(SHELL)
  })

  it('logs the cause code and message to stderr once per cut', async () => {
    const { server, baseUrl } = await cutBodyServer(SHELL)
    servers.push(server)
    await createT3Client({ baseUrl, token: 't' }).shell().catch(() => undefined)
    expect(stderr).toHaveBeenCalledTimes(3)
    const line = String(stderr.mock.calls[0]?.[0])
    expect(line).toContain(SHELL)
    expect(line).toMatch(/UND_ERR_SOCKET/)
    expect(line).toMatch(/other side closed/)
  })
})
