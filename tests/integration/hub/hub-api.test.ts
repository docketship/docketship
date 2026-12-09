import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp, type HubOptions } from '../../../packages/hub/src/app.ts'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const servers: Server[] = []

/** Starts a hub on port 0; every server closes in afterAll. */
const start = async (overrides: Partial<HubOptions> = {}): Promise<string> => {
  const { server, base } = await listenHub(createHubApp({ token: TOKEN, version: '9.9.9', ...overrides }))
  servers.push(server)
  return base
}

const base = await start()

afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const auth = { Authorization: `Bearer ${TOKEN}` }
const jsonHeaders = { ...auth, 'Content-Type': 'application/json' }

interface ErrorBody {
  name: string
  message: string
  code: number
  className: string
  data?: unknown
}

/** Asserts the response is a Feathers error with the given status and name, and nothing beyond the documented fields. */
const expectFeathersError = async (res: Response, code: number, name: string): Promise<ErrorBody> => {
  expect(res.status).toBe(code)
  expect(res.headers.get('content-type')).toMatch(/application\/json/)
  const body = (await res.json()) as ErrorBody
  expect(body.name).toBe(name)
  expect(body.code).toBe(code)
  expect(typeof body.message).toBe('string')
  expect(typeof body.className).toBe('string')
  expect(Object.keys(body).filter((key) => !['name', 'message', 'code', 'className', 'data'].includes(key))).toEqual([])
  return body
}

describe('hub REST API', () => {
  it('rejects a call without the bearer token with 401 and accepts one with it', async () => {
    await expectFeathersError(await fetch(`${base}/api/system`), 401, 'NotAuthenticated')
    await expectFeathersError(await fetch(`${base}/api/system`, { headers: { Authorization: 'Bearer nope' } }), 401, 'NotAuthenticated')
    const ok = await fetch(`${base}/api/system`, { headers: auth })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true, version: '9.9.9', policy: false })
  })

  it('reaches the custom method through POST /api/system:refresh', async () => {
    const res = await fetch(`${base}/api/system:refresh`, { method: 'POST', headers: jsonHeaders, body: '{}' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ queued: true })
    expect((await fetch(`${base}/api/system:refresh`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(401)
  })

  it('returns the Feathers page shape from GET /api/rows (an empty hub holds no rows)', async () => {
    const res = await fetch(`${base}/api/rows?$limit=1&$sort[key]=1`, { headers: auth })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ total: 0, limit: 1, skip: 0, data: [] })
  })

  it('caps $limit at the service maximum', async () => {
    const res = await fetch(`${base}/api/rows?$limit=100000`, { headers: auth })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { limit: number }).limit).toBe(5000)
  })

  it('returns a Feathers NotFound for a missing row key', async () => {
    await expectFeathersError(await fetch(`${base}/api/rows/${encodeURIComponent('story:a/b#99')}`, { headers: auth }), 404, 'NotFound')
  })

  it.each(['bogus=2', '$foo=1', 'name[$like]=x', '$sort[bogus]=1', '$or[0][bogus]=1', '$limit=abc'])('rejects the query ?%s with 400', async (query) => {
    await expectFeathersError(await fetch(`${base}/api/rows?${query}`, { headers: auth }), 400, 'BadRequest')
  })

  it('rejects an undeclared RPC verb with 405, on any service', async () => {
    await expectFeathersError(await fetch(`${base}/api/system:bogus`, { method: 'POST', headers: jsonHeaders, body: '{}' }), 405, 'MethodNotAllowed')
    await expectFeathersError(await fetch(`${base}/api/rows:refresh`, { method: 'POST', headers: jsonHeaders, body: '{}' }), 405, 'MethodNotAllowed')
    await expectFeathersError(await fetch(`${base}/api/rows/1:refresh`, { method: 'POST', headers: jsonHeaders, body: '{}' }), 405, 'MethodNotAllowed')
  })

  it('answers an unauthenticated call with 401 before it looks at the verb or the body', async () => {
    await expectFeathersError(await fetch(`${base}/api/system:bogus`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), 401, 'NotAuthenticated')
    await expectFeathersError(await fetch(`${base}/api/system:refresh`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' }), 401, 'NotAuthenticated')
    await expectFeathersError(await fetch(`${base}/api/nope`), 401, 'NotAuthenticated')
  })

  it('answers a malformed JSON body with 400', async () => {
    const body = await expectFeathersError(await fetch(`${base}/api/system:refresh`, { method: 'POST', headers: jsonHeaders, body: '{bad' }), 400, 'BadRequest')
    expect(body.message).not.toMatch(/Unexpected token/)
  })

  it('renders 404 for an unknown path and 405 for an HTTP method the service does not declare, as Feathers errors even for an HTML client', async () => {
    await expectFeathersError(await fetch(`${base}/api/nope`, { headers: auth }), 404, 'NotFound')
    await expectFeathersError(await fetch(`${base}/elsewhere`, { headers: { Accept: 'text/html' } }), 404, 'NotFound')
    await expectFeathersError(await fetch(`${base}/api/rows/1`, { method: 'DELETE', headers: auth }), 405, 'MethodNotAllowed')
  })

  it('renders an unexpected service failure as a 500 GeneralError without leaking its message', async () => {
    const url = await start({
      refresh: () => {
        throw new Error('database password is hunter2')
      },
    })
    const body = await expectFeathersError(await fetch(`${url}/api/system:refresh`, { method: 'POST', headers: jsonHeaders, body: '{}' }), 500, 'GeneralError')
    expect(body.message).not.toContain('hunter2')
  })

  it('refuses an empty token', () => {
    expect(() => createHubApp({ token: '', version: '1' })).toThrow(/token/)
  })
})
