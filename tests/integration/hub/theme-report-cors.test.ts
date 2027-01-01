// docketship#3301: `/api/theme/report` answers CORS only for the T3 origins the config lists (`t3Origins`), and echoes that origin, never `*`.
// The one-time token in the body is the route's credential; the origin check keeps other pages from reading the answer.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/index.ts'
import { DEFAULT_T3_ORIGINS } from '../../../packages/hub/src/theme-report.ts'
import { listenHub } from '../../helpers/hub-listen.js'

const LISTED = 'https://t3.example.test'
const EVIL = 'https://evil.example'

const servers: Server[] = []
afterAll(() => Promise.all(servers.map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections() }))))

const start = async (t3Origins?: readonly string[]) => {
  const app = createHubApp({ token: 'test-token', version: '1', ...(t3Origins === undefined ? {} : { t3Origins }) })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return `${base}/api/theme/report`
}
const preflight = (url: string, origin: string) => fetch(url, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST' } })
const post = (url: string, origin: string) => fetch(url, { method: 'POST', headers: { origin, 'content-type': 'text/plain' }, body: JSON.stringify({ token: 'x', vars: {} }) })

describe('theme-report CORS (#3301)', () => {
  // #96: the route is a sub-path of the theme group; the top-level `t3-theme-report` segment is gone from the spec and the router.
  it('answers 404 at the old path /api/t3-theme-report for a preflight and a post', async () => {
    const url = (await start([LISTED])).replace('/api/theme/report', '/api/t3-theme-report')
    const headers = { authorization: 'Bearer test-token', origin: LISTED }
    expect((await fetch(url, { method: 'OPTIONS', headers })).status).toBe(404)
    expect((await fetch(url, { method: 'POST', headers, body: '{}' })).status).toBe(404)
  })

  it('gives a preflight from an unlisted origin no allow-origin header', async () => {
    const res = await preflight(await start([LISTED]), EVIL)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('echoes a listed origin on a preflight, with the private-network header the frame needs', async () => {
    const res = await preflight(await start([LISTED]), LISTED)
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe(LISTED)
    expect(res.headers.get('access-control-allow-private-network')).toBe('true')
    expect(res.headers.get('vary')?.toLowerCase()).toContain('origin')
  })

  it('withholds allow-origin from a POST by an unlisted origin and echoes it for a listed one', async () => {
    const url = await start([LISTED])
    expect((await post(url, EVIL)).headers.get('access-control-allow-origin')).toBeNull()
    expect((await post(url, LISTED)).headers.get('access-control-allow-origin')).toBe(LISTED)
  })

  it('never answers a wildcard', async () => {
    const url = await start([LISTED])
    for (const origin of [LISTED, EVIL, 'null']) {
      expect((await preflight(url, origin)).headers.get('access-control-allow-origin')).not.toBe('*')
    }
  })

  it('lists the T3 frame origins by default: the sandboxed frame (null) and the desktop app page', async () => {
    expect(DEFAULT_T3_ORIGINS).toEqual(['null', 't3code://app'])
    const url = await start()
    expect((await preflight(url, 'null')).headers.get('access-control-allow-origin')).toBe('null')
    expect((await preflight(url, 't3code://app')).headers.get('access-control-allow-origin')).toBe('t3code://app')
    expect((await preflight(url, EVIL)).headers.get('access-control-allow-origin')).toBeNull()
  })
})
