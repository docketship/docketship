// docketship#3986: `GET /api/hub-resource/heap` answers the hub's own heap after an in-process garbage collection (`?gc=true`), or as it stands with no collection.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/app.ts'
import { createHeapReader } from '../../../packages/hub/src/hub-resource-live.ts'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

/** A reader whose memory figures drop by 100 MB when `collectGarbage` runs, so a reading taken before the collection differs from one taken after it. */
const fakeReader = () => {
  let collections = 0
  const reader = createHeapReader({
    collectGarbage: async () => {
      collections += 1
    },
    uptimeSeconds: () => 600.4,
    memory: () => ({ heapUsed: 300_000_000 - collections * 100_000_000, heapTotal: 400_000_000, rss: 500_000_000 }),
  })
  return { reader, collections: () => collections }
}

const heap = async (query: string, reader: ReturnType<typeof createHeapReader> | undefined, token: string | null = TOKEN): Promise<Response> => {
  const { server, base } = await listenHub(createHubApp({ token: TOKEN, version: '1', ...(reader === undefined ? {} : { heap: reader }) }))
  servers.push(server)
  return fetch(`${base}/api/hub-resource/heap${query}`, token === null ? {} : { headers: { Authorization: `Bearer ${token}` } })
}

describe('GET /api/hub-resource/heap on the hub', () => {
  it('collects once with gc=true and answers the four figures read after the collection', async () => {
    const { reader, collections } = fakeReader()
    const res = await heap('?gc=true', reader)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ uptimeSeconds: 600, heapUsedBytes: 200_000_000, heapTotalBytes: 400_000_000, rssBytes: 500_000_000 })
    expect(collections()).toBe(1)
  })

  it('makes no collection without gc and with gc=false', async () => {
    const { reader, collections } = fakeReader()
    const plain = await heap('', reader)
    expect(await plain.json()).toEqual({ uptimeSeconds: 600, heapUsedBytes: 300_000_000, heapTotalBytes: 400_000_000, rssBytes: 500_000_000 })
    const off = await heap('?gc=false', reader)
    expect(off.status).toBe(200)
    expect(collections()).toBe(0)
  })

  it('answers 400 for an unknown query key and 404 for an id other than heap', async () => {
    const { reader } = fakeReader()
    expect((await heap('?force=1', reader)).status).toBe(400)
    expect((await heap('?gc=maybe', reader)).status).toBe(400)
    const { server, base } = await listenHub(createHubApp({ token: TOKEN, version: '1', heap: reader }))
    servers.push(server)
    expect((await fetch(`${base}/api/hub-resource/other`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status).toBe(404)
  })

  // docketship#4360: `gc=last-resort` runs V8's last-resort collection (the one the agent runs after a full read, #4121) and answers how long it took.
  it('runs the last-resort collection once with gc=last-resort, not the plain one, and answers the figures plus collectMs', async () => {
    let plain = 0
    let lastResort = 0
    let clock = 1_000
    const reader = createHeapReader({
      collectGarbage: async () => { plain += 1 },
      collectLastResort: async () => { lastResort += 1; clock += 35 },
      now: () => clock,
      uptimeSeconds: () => 600.4,
      memory: () => ({ heapUsed: 200_000_000, heapTotal: 400_000_000, rss: 500_000_000 }),
    })
    const res = await heap('?gc=last-resort', reader)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ uptimeSeconds: 600, heapUsedBytes: 200_000_000, heapTotalBytes: 400_000_000, rssBytes: 500_000_000, collectMs: 35 })
    expect({ plain, lastResort }).toEqual({ plain: 0, lastResort: 1 })
  })

  it('answers no collectMs for gc=true, so a plain read keeps its four figures', async () => {
    const { reader } = fakeReader()
    expect(Object.keys(await (await heap('?gc=true', reader)).json())).toEqual(['uptimeSeconds', 'heapUsedBytes', 'heapTotalBytes', 'rssBytes'])
  })

  it('needs the bearer token', async () => {
    const { reader, collections } = fakeReader()
    expect((await heap('?gc=true', reader, null)).status).toBe(401)
    expect(collections()).toBe(0)
  })

  it('answers 503 from a hub that has no heap reader', async () => {
    expect((await heap('?gc=true', undefined)).status).toBe(503)
  })
})
