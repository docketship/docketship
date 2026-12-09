// #2812 (epic #2591, #2634): a hub whose state store is a `sqlite:` file boots and serves with no Redis at all. The state store is `openStateStore('sqlite:<file>')`, the hub store
// is a SQLite file, and the four read flags are on. The T3 side is the real agent (`agentCli`) over a fixture statev2.sqlite, so the snapshot reaches the hub the way production sends it.
// No test spawns `gh` or T3.
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { agentCli, type AgentCliDeps } from '../../../packages/agent/src/cli.ts'
import { createT3Commands, createT3ThreadReader } from '../../../packages/agent/src/index.js'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { openStateStore } from '../../../src/state/open-state-store.ts'
import { copyState } from '../../../src/state/state-copy.ts'
import { createStateThreadStore } from '../../../packages/hub/src/thread-store.ts'
import { linkThread } from '../../helpers/link-threads.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { createFixture, fakeClient, T1 } from '../agent/agent-fixture.js'
import { tmpDir } from '../../helpers/tmp.ts'

const TOKEN = 'test-token'
const REPO = 'Acme/App'
const KEY7 = 'story:Acme/App#7'
const auth = { Authorization: `Bearer ${TOKEN}` }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const issue = (number: number): MirrorIssue => ({
  number,
  title: `Story ${number}`,
  state: 'open',
  stateReason: null,
  body: `## Done when\n- [ ] it works (${number})\n`,
  url: `https://github.com/acme/app/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }],
  comments: [],
})

async function until(check: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

describe('a hub over a sqlite: state store, with Redis absent (#2812)', () => {
  it('starts with every store flag on, takes an agent snapshot, and serves /api/threads and /api/rows', async () => {
    const dir = tmpDir('hub-sqlite-state-')
    // The hub's state store and its hub store are two SQLite files; no Redis URL exists in this process.
    const state = openStateStore(`sqlite:${join(dir, 'state.sqlite')}`)
    const hubStore = openHubStore({ path: join(dir, 'hub.sqlite') })
    const mirror = createHubMirrorStore(hubStore, () => undefined)
    await mirror.saveIssues(REPO, [issue(7)], [7], [])
    await mirror.savePrs(REPO, [], [], [])
    await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })

    const hub: RunningHub = await startHubServer({
      port: 0, token: TOKEN, version: 'test', store: state, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20,
      hubStore, incrementalDerive: true, 
    })
    cleanups.push(() => hub.stop())

    // The agent reports one T3 thread over the agent link.
    const fx = createFixture()
    cleanups.push(() => fx.close())
    fx.thread('thr-a', T1)
    const { client } = fakeClient()
    let stop: () => void = () => undefined
    const stopped = new Promise<void>((resolve) => {
      stop = resolve
    })
    const deps: AgentCliDeps = {
      env: { DOCKETSHIP_HUB_TOKEN: TOKEN },
      hostname: () => 'alpha.local',
      out: () => undefined,
      err: () => undefined,
      newId: () => 'generated-id',
      now: () => new Date('2026-10-09T12:00:00.000Z'),
      untilStopped: () => stopped,
      t3: async () => ({
        reader: createT3ThreadReader({ dbPath: fx.dbPath, now: () => new Date('2026-10-09T12:00:00.000Z'), warn: () => undefined }),
        commands: createT3Commands({ client, newId: () => 'generated-id', openThread: async () => undefined, environmentId: () => null }),
        environmentId: null,
      }),
      pollIntervalMs: 50,
    }
    const exit = agentCli(['run', '--hub', hub.url], deps)
    cleanups.push(async () => {
      stop()
      await exit
    })

    const threads = async (): Promise<Array<{ threadId: string; machineId: string }>> =>
      ((await (await fetch(`${hub.url}/api/threads`, { headers: auth })).json()) as { data: Array<{ threadId: string; machineId: string }> }).data
    await until(async () => (await threads()).length === 1)
    expect(await threads()).toMatchObject([{ threadId: 'thr-a', machineId: 'alpha.local' }])

    const res = await fetch(`${hub.url}/api/rows?$limit=100`, { headers: auth })
    expect(res.status).toBe(200)
    const rows = (await res.json()) as { data: Array<{ key: string }> }
    expect(rows.data.map((row) => row.key)).toContain(KEY7)
  })

  it('serves a machine and its thread after `copyState` moved the state store from a stand-in for Redis into the SQLite file', async () => {
    const dir = tmpDir('hub-sqlite-copy-')
    // The stand-in for Redis holds the mirror and machine m1's boot record (its seq and stale flag); the thread itself sits in the hub store, as under --threads-from-store.
    const redis = createMemoryStateStore()
    const hubStore = openHubStore({ path: join(dir, 'hub.sqlite') })
    const mirror = createHubMirrorStore(hubStore, () => undefined)
    await mirror.saveIssues(REPO, [issue(7)], [7], [])
    await mirror.savePrs(REPO, [], [], [])
    await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    await createStateThreadStore(withKeyPrefix(redis, 'hub:')).replace('m1', { bootId: 'boot-1', lastSeq: 1, stale: false, threads: [] })
    hubStore.upsert('threads', [{ machine: 'm1', threadId: 'thr-9', data: linkThread(9) }])

    const state = openStateStore(`sqlite:${join(dir, 'state.sqlite')}`)
    const report = await copyState(redis, state)
    expect(report.written.records).toBeGreaterThan(0)
    await redis.close()

    const hub = await startHubServer({
      port: 0, token: TOKEN, version: 'test', store: state, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20,
      hubStore, incrementalDerive: true, 
    })
    cleanups.push(() => hub.stop())
    const threads = (await (await fetch(`${hub.url}/api/threads`, { headers: auth })).json()) as { data: Array<{ threadId: string; machineId: string }> }
    expect(threads.data).toMatchObject([{ threadId: 'thr-9', machineId: 'm1' }])
    const rows = (await (await fetch(`${hub.url}/api/rows?$limit=100`, { headers: auth })).json()) as { data: Array<{ key: string }> }
    expect(rows.data.map((row) => row.key)).toContain(KEY7)
  })
})
