// docketship#3986: `docketship hub heap [--gc]` prints one line from `GET /api/hub-resource/heap`.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/app.ts'
import { hubCli, type HubCliDeps } from '../../../packages/hub/src/cli.ts'
import { createHeapReader } from '../../../packages/hub/src/hub-resource-live.ts'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const run = async (argv: string[], collections: { count: number }, env: Record<string, string> = {}) => {
  const reader = createHeapReader({
    collectGarbage: async () => {
      collections.count += 1
    },
    uptimeSeconds: () => 612.9,
    memory: () => ({ heapUsed: 190_000_000 - collections.count * 40_000_000, heapTotal: 256_000_000, rss: 310_000_000 }),
  })
  const { server, base } = await listenHub(createHubApp({ token: TOKEN, version: '1', heap: reader }))
  servers.push(server)
  const out: string[] = []
  const err: string[] = []
  const deps: HubCliDeps = {
    env: { DOCKETSHIP_HUB_URL: base, DOCKETSHIP_API_TOKEN: TOKEN, ...env },
    fetch: (input, init) => fetch(input, init),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    pid: 1,
    tmpRoot: '/tmp',
    now: () => new Date('2026-11-21T00:00:00Z'),
    newId: () => 'id',
    untilStopped: () => new Promise<void>(() => undefined),
  }
  const code = await hubCli(argv, deps)
  return { code, out, err }
}

describe('docketship hub heap', () => {
  it('--gc prints uptime, heap and rss in whole seconds and megabytes after one collection', async () => {
    const collections = { count: 0 }
    const result = await run(['heap', '--gc'], collections)
    expect(result).toEqual({ code: 0, out: ['uptime=612 heap=150 rss=310'], err: [] })
    expect(collections.count).toBe(1)
  })

  it('without --gc prints the same line shape and collects nothing', async () => {
    const collections = { count: 0 }
    const result = await run(['heap'], collections)
    expect(result).toEqual({ code: 0, out: ['uptime=612 heap=190 rss=310'], err: [] })
    expect(collections.count).toBe(0)
  })

  it('exits 1 and prints the hub error when the token is wrong', async () => {
    const result = await run(['heap', '--gc'], { count: 0 }, { DOCKETSHIP_API_TOKEN: 'wrong' })
    expect(result.code).toBe(1)
    expect(result.out).toEqual([])
  })

  it('rejects --gc on another subcommand', async () => {
    const result = await run(['get', '/api/doctor', '--gc'], { count: 0 })
    expect(result.code).toBe(2)
  })
})
