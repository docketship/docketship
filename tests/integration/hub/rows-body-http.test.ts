// docketship#4008: `GET /api/rows` answers a repeat read from one serialized body. A reader sees the bytes `JSON.stringify` gave before: the same JSON text, the same content type and a content length that matches.
// No test spawns `gh` or reaches the network; the GitHub reads and the clock are injected.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createRowsBodyCache, type RowsBodyCache } from '../../../packages/hub/src/rows-body-cache.ts'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const NOW = new Date('2026-11-05T12:00:00.000Z')
const auth = { Authorization: `Bearer ${TOKEN}` }
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'tok', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'tok', expiresAt: Date.UTC(2030, 0, 1), cached: false }) }
const story = (number: number): MirrorIssue => ({
  number,
  title: `Story ${number} é`,
  state: 'open',
  stateReason: null,
  body: `About ${number}.\n\n## Done when\n- [ ] it works (${number})\n`,
  url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }],
  comments: [],
})

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

const hub = async (rowsBodies?: RowsBodyCache): Promise<string> => {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  await mirror.saveIssues(REPO, [story(7), story(8), story(9)], [7, 8, 9], [])
  await mirror.saveMeta(REPO, META)
  const github = createHubGithub({
    store: state,
    repos: [REPO],
    gh: { run: async () => ({ stdout: '{}', stderr: '' }) },
    broker,
    cooldownMs: 0,
    readGraph: async (repo) => ({ graph: { repo, defaultBranch: 'develop', issues: [] }, cost: { total: 1, requests: 1, remaining: 4999, resetAt: '2026-11-05T13:00:00Z' } }),
    readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
  })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const app = createHubApp({ token: TOKEN, version: '1', github, link, allowCommands: false, rows: { now: () => NOW }, ...(rowsBodies === undefined ? {} : { rowsBodies }) })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return base
}

const READS = ['/api/rows?$limit=5000&$skip=0', '/api/rows?section=ready&$limit=5000', '/api/rows?$limit=1&$skip=1', '/api/rows?$limit=5000&$select=key&$select=title']

/** The real cache, with the Buffers it returned kept in order. */
const recording = (): RowsBodyCache & { served: Buffer[] } => {
  const inner = createRowsBodyCache(16)
  const served: Buffer[] = []
  return { served, size: inner.size, body: (key, page) => { const body = inner.body(key, page); served.push(body); return body } }
}

describe('rows body over HTTP (docketship#4008)', () => {
  it.each(['/api/rows?$limit=5000&$skip=0', '/api/rows?section=ready&$limit=5000'])('serves a second read of %s from the same Buffer as the first', async (path) => {
    const cache = recording()
    const base = await hub(cache)
    await (await fetch(`${base}${path}`, { headers: auth })).text()
    await (await fetch(`${base}${path}`, { headers: auth })).text()
    expect(cache.served).toHaveLength(2)
    expect(cache.served[1]).toBe(cache.served[0])
  })

  it('does not cache a result that is not a rows page', async () => {
    const cache = recording()
    const base = await hub(cache)
    await (await fetch(`${base}/api/system`, { headers: auth })).text()
    expect(cache.served).toHaveLength(0)
  })

  it.each(READS)('answers %s with the same JSON text twice, and a content length that matches', async (path) => {
    const base = await hub()
    const headers = { ...auth, 'Accept-Encoding': 'identity' }
    const first = await fetch(`${base}${path}`, { headers })
    const firstText = await first.text()
    const second = await fetch(`${base}${path}`, { headers })
    const secondText = await second.text()
    expect(first.status).toBe(200)
    expect(first.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(secondText).toBe(firstText)
    expect(firstText).toBe(JSON.stringify(JSON.parse(firstText)))
    expect(Number(second.headers.get('content-length'))).toBe(Buffer.byteLength(secondText))
  })

  it('compresses large rows pages with cached gzip when the client accepts gzip', async () => {
    const base = await hub()
    const plain = await (await fetch(`${base}/api/rows?$limit=5000&$skip=0`, { headers: { ...auth, 'Accept-Encoding': 'identity' } })).text()
    const res = await fetch(`${base}/api/rows?$limit=5000&$skip=0`, { headers: { ...auth, 'Accept-Encoding': 'gzip' } })
    const decoded = await res.text()
    expect(res.status).toBe(200)
    expect(res.headers.get('content-encoding')).toBe('gzip')
    expect(res.headers.get('vary')?.toLowerCase()).toContain('accept-encoding')
    expect(Number(res.headers.get('content-length'))).toBeLessThan(Buffer.byteLength(plain))
    expect(decoded).toBe(plain)
  })

  it('reads a page with rows in it, so the cached body is not an empty page', async () => {
    const base = await hub()
    const body = (await (await fetch(`${base}/api/rows?$limit=5000`, { headers: auth })).json()) as { total: number; data: Array<{ key: string }> }
    expect(body.total).toBeGreaterThanOrEqual(3)
    expect(body.data.map((row) => row.key)).toContain('story:acme/app#8')
  })
})
