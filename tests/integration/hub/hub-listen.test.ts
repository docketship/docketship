// #2074: a test hub on the wildcard address let a server from another worker bind 127.0.0.1 on the same port and answer the test's requests
// with its own bearer check (401). `listenHub` binds 127.0.0.1, so that second bind fails and the test's requests reach its own hub.
import { readdirSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/app.ts'
import { HUB_TEST_HOST, listenHub } from '../../helpers/hub-listen.js'

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

/** Binds a server that answers 401 to every request on `host:port`, and returns the bind error, or null when the bind succeeds. */
const bindStranger = (port: number, host: string): Promise<NodeJS.ErrnoException | null> => new Promise((resolve) => {
  const stranger = createServer((_req, res) => { res.statusCode = 401; res.end() })
  stranger.once('error', (error: NodeJS.ErrnoException) => resolve(error))
  stranger.listen(port, host, () => { servers.push(stranger); resolve(null) })
})

describe('listenHub', () => {
  it('binds the address the tests dial, so another server cannot take its port there', async () => {
    const { server, port, base } = await listenHub(createHubApp({ token: 'hub-listen-token', version: '1' }))
    servers.push(server)
    expect(base).toBe(`http://${HUB_TEST_HOST}:${port}`)
    expect((await bindStranger(port, HUB_TEST_HOST))?.code).toBe('EADDRINUSE')
    const res = await fetch(`${base}/api/repos/acme/app/issues`, { headers: { Authorization: 'Bearer hub-listen-token' } })
    expect(res.status).not.toBe(401)
  })
})

// #2688: row-gaps.test.ts started its hub with `app.listen(0)` (the wildcard address) and dialed 127.0.0.1, so a full run under load failed once with
// `connect ETIMEDOUT 127.0.0.1:56957`. Five other hub tests had the same call. A hub test binds through `listenHub`.
describe('hub tests', () => {
  it('start their hub through listenHub, never `.listen(0)` on the wildcard address', () => {
    const dir = join(import.meta.dirname)
    const offenders = readdirSync(dir)
      .filter((name) => name.endsWith('.test.ts') && name !== 'hub-listen.test.ts')
      .filter((name) => /\.listen\(0\)/.test(readFileSync(join(dir, name), 'utf8')))
    expect(offenders).toEqual([])
  })
})
