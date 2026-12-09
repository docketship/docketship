// docketship#3890: the hub copies nothing from the shared state store into its SQLite store at start, and a hub with no Redis URL opens no Redis connection. The state store here is the memory store, the SQLite store is real, and `ioredis` is replaced by a constructor that counts its calls.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { createStateThreadStore } from '../../../packages/hub/src/thread-store.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import { linkThread } from '../../helpers/link-threads.ts'

const redisConnections = vi.hoisted(() => ({ opened: 0 }))
vi.mock('ioredis', () => ({
  Redis: class {
    constructor() {
      redisConnections.opened += 1
    }
  },
}))

const REPO = 'Acme/App'
const KEY7 = 'story:Acme/App#7'
const LAUNCH = { threadId: 'thr-failed', subjectKey: KEY7, kind: 'start', createdAt: '2026-11-05T10:00:00.000Z', attempts: 1, attemptedAt: '2026-11-05T10:00:00.000Z', errorCode: 't3-rejected', errorText: 'T3 said no', dismissedAt: null, owner: 'beta' }

const issue = (number: number): MirrorIssue => ({
  number,
  title: `Story ${number}`,
  state: 'open',
  stateReason: null,
  body: '## Done when\n- [ ] it works\n',
  url: `https://github.com/acme/app/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }],
  comments: [],
})

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A state store that holds one issue, one launch record and two threads, beside an empty SQLite store. */
async function filledStateStore() {
  const raw = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') })
  await mirror.saveIssues(REPO, [issue(7)], [7], [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  await raw.putRecords('launch', { [KEY7]: LAUNCH })
  await createStateThreadStore(withKeyPrefix(raw, 'hub:')).replace('m1', { bootId: 'b', lastSeq: 1, stale: false, threads: [linkThread(1), linkThread(2)] })
  return raw
}

describe('the hub start copies nothing from the state store into SQLite', () => {
  it('leaves the threads and ledger tables empty and logs no seed, and opens no Redis connection', async () => {
    const raw = await filledStateStore()
    const hubStore = openHubStore({ path: ':memory:' })
    const logs: string[] = []
    const hub = await startHubServer({ port: 0, token: 't', version: 'test', store: raw, repos: () => [REPO], log: (line) => logs.push(line), ledgerPollMs: 20, allowCommands: true, hubStore })
    cleanups.push(() => hub.stop())
    expect(hubStore.listMachine('m1')).toEqual([])
    expect(hubStore.listLedger('')).toEqual([])
    expect(logs.filter((line) => line.includes('seed'))).toEqual([])
    expect(redisConnections.opened).toBe(0)
  })
})

describe('the hub runs no state-store-to-SQLite comparison (docketship#5574)', () => {
  it('logs no comparison result after every timer the start armed has fired, and still writes nothing into SQLite', async () => {
    const raw = await filledStateStore()
    const hubStore = openHubStore({ path: ':memory:' })
    const logs: string[] = []
    const armed: Array<() => void> = []
    const timers = { random: () => 0, schedule: (run: () => void) => (armed.push(run), () => undefined) }
    const hub = await startHubServer({ port: 0, token: 't', version: 'test', store: raw, repos: () => [REPO], log: (line) => logs.push(line), ledgerPollMs: 20, allowCommands: true, hubStore, timers })
    cleanups.push(() => hub.stop())
    for (const run of armed.splice(0)) run()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(logs.filter((line) => /compared \d+ (repos|machines)|mismatch/.test(line))).toEqual([])
    expect(hubStore.listMachine('m1')).toEqual([])
    expect(hubStore.listRepo('issues', 'acme/app')).toEqual([])
  })
})
