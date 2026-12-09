// A press from the picker is accepted while the rows derive is busy: the row verbs read the held rows, act, and schedule a recompute. A compute that never finishes (the thread list below never resolves)
// stands in for a derive that takes seconds on a loaded hub. `find` serves the held rows while one compute runs instead of starting a second.
import type { Server } from 'node:http'
import type { ThreadSchema } from '@docketship/contracts'
import type { z } from 'zod'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import type { RowWrites } from '../../../packages/hub/src/row-writes.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/adapters/../state-store-mirror.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const NOW = new Date('2026-11-05T12:00:00.000Z')
const KEY = `story:${REPO}#7`
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
const issue = (number: number): MirrorIssue => ({
  number, title: `Story ${number}`, state: 'open', stateReason: null, body: `## Done when\n- [ ] it works (${number})\n`, url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }], comments: [],
})

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

/** A hub whose thread list can be made to hang, and whose writes are recorded. `moveStamp` changes the stamp so the next read wants a recompute. */
const hub = async (extra: { minRecomputeMs?: number } = {}) => {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  await mirror.saveIssues(REPO, [issue(7), issue(8)], [7, 8], [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, META)
  const github = createHubGithub({ store: state, repos: [REPO] })
  const threadStore = createMemoryThreadStore()
  await threadStore.replace('m1', { bootId: 'b1', lastSeq: 1, stale: false, threads: [] as Array<z.infer<typeof ThreadSchema>> })
  const real = createAgentLink({ store: threadStore, timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const gate = { hang: false, lists: 0, version: 0 }
  const link = Object.assign(Object.create(real) as typeof real, real, {
    list: () => { gate.lists += 1; return gate.hang ? new Promise<never>(() => undefined) : real.list() },
    version: () => real.version() + gate.version,
  })
  const calls: string[] = []
  const writes = new Proxy({}, { get: (_target, name) => async (...args: unknown[]) => { calls.push(String(name)); return args.length >= 0 } }) as unknown as RowWrites
  const app = createHubApp({ token: TOKEN, version: '1', github, link, rows: { now: () => NOW, writes, answerWaitMs: 300, ...extra } })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return { base, gate, calls }
}

const within = async <T>(ms: number, work: Promise<T>): Promise<T | 'timeout'> => Promise.race([work, new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ms))])

describe('a press while the rows derive is running', () => {
  it('answers a ledger verb from the held rows and writes at once, with the compute still open', async () => {
    const { base, gate, calls } = await hub()
    expect((await fetch(`${base}/api/rows`, { headers: auth })).status).toBe(200)
    gate.hang = true
    gate.version += 1
    const pressed = fetch(`${base}/api/rows/${encodeURIComponent(KEY)}:snooze`, { method: 'POST', headers: auth, body: '{}' })
    // The write lands before the answer: it does not wait on the compute.
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(calls).toContain('setSnooze')
    const res = await within(1500, pressed)
    expect(res).not.toBe('timeout')
    expect((res as Response).status).toBe(200)
    expect(calls).toContain('setSnooze')
    expect(((await (res as Response).json()) as { key: string }).key).toBe(KEY)
  })

  it('serves find from the held rows while one compute runs, and starts no second compute', async () => {
    const { base, gate } = await hub()
    await fetch(`${base}/api/rows`, { headers: auth })
    gate.hang = true
    gate.version += 1
    // The first find after the stamp moved starts the one compute (it hangs); it is not awaited.
    void fetch(`${base}/api/rows`, { headers: auth }).catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 100))
    gate.version += 1
    const listsBefore = gate.lists
    const second = await within(1500, fetch(`${base}/api/rows`, { headers: auth }))
    expect(second).not.toBe('timeout')
    expect(((await (second as Response).json()) as { total: number }).total).toBeGreaterThan(0)
    expect(gate.lists).toBe(listsBefore)
  })
})

describe('a burst of stamp moves', () => {
  it('recomputes once inside the minimum interval and serves the held rows to the other reads', async () => {
    const { base, gate } = await hub({ minRecomputeMs: 60_000 })
    await fetch(`${base}/api/rows`, { headers: auth })
    const listsBefore = gate.lists
    for (let i = 0; i < 10; i += 1) {
      gate.version += 1
      expect(((await (await fetch(`${base}/api/rows`, { headers: auth })).json()) as { total: number }).total).toBeGreaterThan(0)
    }
    expect(gate.lists).toBe(listsBefore)
  })
})
