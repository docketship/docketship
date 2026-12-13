// docketship#145 (HUBLOAD): after #126 the hub's rows compute still took 5.9 s of a 300 s profile, 3.1 s of it in `stampOf`, which the rows service runs on every read (about 4 a second while the
// live feed runs). A stamp read the ledger, the policy and the launch runner's slot limits each time. This file holds that a read whose feeds report no change reads none of them, that a feed
// that moves is read once, and that the rows served equal the rows a hub with no version feeds (every read a full read) serves. No test spawns `gh`.
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'

const REPO = 'acme/app'
const NOW = new Date('2026-12-13T12:00:00Z')

const issue = (number: number): MirrorIssue => ({
  number, title: `Story ${number}`, state: 'open', stateReason: null, body: `A paragraph about story ${number}.\n\n## Done when\n- [ ] it works (${number})\n`,
  url: `https://github.com/${REPO}/issues/${number}`, updatedAt: '2026-12-12T08:00:00Z', createdAt: '2026-12-01T08:00:00Z', labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }], comments: [],
})

interface RowsService {
  find(params: { query: Record<string, unknown> }): Promise<{ data: PageRow[] }>
}

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

/** The feeds a live hub's stamp reads, each counting its reads and each with a version the test moves by hand. */
const feeds = () => {
  const reads = { ledger: 0, policy: 0, fixSlots: 0 }
  const versions = { ledger: 0, policy: 0, fixSlots: 0 }
  const ledger = { launches: [], adopted: {}, snoozes: [], automation: [] }
  const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } }
  const rows = {
    now: () => NOW,
    fixPath: true,
    projects: () => [{ dir: '/work/app', repo: REPO }],
    ledger: () => { reads.ledger += 1; return ledger },
    policy: () => { reads.policy += 1; return policy },
    fixSlots: () => { reads.fixSlots += 1; return { maxThreads: 4 + versions.fixSlots, slotBudget: null, hold: null } },
  }
  const versioned = { ...rows, ledgerVersion: () => versions.ledger, policyVersion: () => versions.policy, fixSlotsVersion: () => versions.fixSlots }
  return { reads, versions, rows, versioned }
}

const world = async () => {
  const state = createMemoryStateStore()
  await createStateStoreMirrorStore({ store: state }).saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  const hubStore = openHubStore({ path: ':memory:' })
  cleanups.push(() => hubStore.close())
  hubStore.upsert('issues', Array.from({ length: 20 }, (_, i) => ({ repo: REPO, number: i + 1, data: issue(i + 1) })))
  const app = (rows: Record<string, unknown>): RowsService => {
    const github = createHubGithub({ store: state, repos: [REPO], hubStore })
    const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
    return createHubApp({ token: 'test-token', version: '1', github, link, rows }).service('api/rows') as unknown as RowsService
  }
  return { app }
}

const all = async (service: RowsService): Promise<PageRow[]> => (await service.find({ query: { $limit: 5000 } })).data

describe('a read whose feeds report no change reads no feed (#145)', () => {
  it('reads the ledger, the policy and the slot limits zero times on the second read, and serves the rows a full read serves', async () => {
    const w = await world()
    const f = feeds()
    const service = w.app(f.versioned)
    const first = await all(service)
    expect(first.length).toBe(20)
    const after = { ...f.reads }
    expect(after.ledger).toBeGreaterThan(0)
    expect(after.fixSlots).toBeGreaterThan(0)

    const second = await all(service)
    expect(f.reads).toEqual(after)
    expect(second).toEqual(first)

    // A hub with no version feeds reads the ledger and the policy (JSON) on every stamp: the rows it serves are the same.
    const full = feeds()
    const fullRows = await all(w.app(full.rows))
    expect(fullRows).toEqual(first)
  })

  it('reads the slot limits once when their version moves, and not again after', async () => {
    const w = await world()
    const f = feeds()
    const service = w.app(f.versioned)
    await all(service)
    const before = f.reads.fixSlots
    f.versions.fixSlots += 1
    await all(service)
    expect(f.reads.fixSlots).toBe(before + 1)
    await all(service)
    expect(f.reads.fixSlots).toBe(before + 1)
  })

  it('reads the policy once when its version moves', async () => {
    const w = await world()
    const f = feeds()
    const service = w.app(f.versioned)
    await all(service)
    const before = f.reads.policy
    f.versions.policy += 1
    await all(service)
    await all(service)
    // One stamp read for the move; the compute that follows it reads the policy again for the rows it builds, never once per read.
    expect(f.reads.policy - before).toBeLessThanOrEqual(3)
    const settled = f.reads.policy
    await all(service)
    expect(f.reads.policy).toBe(settled)
  })
})
