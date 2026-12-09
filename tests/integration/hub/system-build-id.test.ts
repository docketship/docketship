// docketship#2363: `GET /api/system` carries the build id the hub runs, so `docketship verify-live` can compare it with a merge commit.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/app.ts'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const get = async (buildId?: string) => {
  const { server, base } = await listenHub(createHubApp({ token: TOKEN, version: '9.9.9', ...(buildId === undefined ? {} : { buildId }) }))
  servers.push(server)
  return (await (await fetch(`${base}/api/system`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as Record<string, unknown>
}

describe('hub GET /api/system build id (docketship#2363)', () => {
  it('reports the build id the hub was given', async () => {
    expect(await get('687d177')).toEqual({ ok: true, version: '9.9.9', policy: false, buildId: '687d177' })
  })

  it('omits buildId when the hub was given none', async () => {
    expect(await get()).toEqual({ ok: true, version: '9.9.9', policy: false })
  })
})
