// docketship#5592: `docketship mirror sync` writes the hub's `hub.sqlite`, the one place the hub reads issues and PRs from. The first test runs the command, then starts a hub over the same files and reads the story
// row. The second starts the hub first: the command opens its own connection to the file, and the hub serves the row without a restart, because each rows read derives from what the store holds now
// (`settle()` in `incremental-derive.ts`). A temp SQLite file, a memory state store for the rig and injected reads; no test spawns `gh` or T3.
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { runMirrorSync, type MirrorSyncIo } from '../../../src/cli/commands/mirror-sync-cli.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import type { FetchResult } from '../../../src/producer/issue-graph/fetch.ts'
import type { Graph } from '../../../src/producer/issue-graph/schema.ts'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.ts'
import { testConfig } from '../../helpers/config.ts'
import { fakeGitHub } from '../../helpers/fakes/github.ts'
import { findRow, keyOf, REPO, rig, stopRigs } from '../../helpers/hub-rig.ts'
import { tmpDir } from '../../helpers/tmp.ts'

vi.setConfig({ testTimeout: 30_000 })
afterEach(stopRigs)

const ISSUE = 41

/** The command's own io over `stateDir`: one open story issue, no PR, and a real `hub.sqlite` in the directory. */
const syncIo = (stateDir: string): MirrorSyncIo => ({
  openHub: (path) => openHubStore({ path }),
  gh: fakeGitHub({ run: async () => { throw new Error('the test never runs gh') } }),
  readGraph: async (repo): Promise<FetchResult> => {
    const graph: Graph = {
      repo,
      defaultBranch: 'develop',
      issues: [{
        number: ISSUE,
        title: `Story ${ISSUE}`,
        state: 'OPEN',
        stateReason: null,
        body: '## Done when\n- [ ] it works\n',
        url: `https://github.com/${repo}/issues/${ISSUE}`,
        updatedAt: '2026-11-04T08:00:00Z',
        labels: ['story', 'approved'],
        parent: null,
        blockedBy: { total: 0, nodes: [] },
        comments: [],
        prs: [],
      }],
    }
    return { graph, cost: { total: 1, requests: 1, remaining: 4999 } }
  },
  readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: 'p-1', checkEtags: {} }),
  loadConfig: () => testConfig({ environments: [], prefsPath: '/tmp/prefs.json', registryPath: '/tmp/projects.json', stateDir }),
  out: () => undefined,
  err: (line) => { throw new Error(`mirror sync wrote to stderr: ${line}`) },
})

const until = async <T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> => {
  const deadline = Date.now() + 8000
  for (;;) {
    const value = await read()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`condition not met; last value ${JSON.stringify(value)}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('docketship mirror sync reaches the hub (docketship#5592)', () => {
  it('a hub started over the files the command wrote serves the story row of the issue it read', async () => {
    const stateDir = tmpDir('mirror-sync-hub-')
    const raw = createMemoryStateStore()
    expect(await runMirrorSync(['sync', REPO], syncIo(stateDir))).toBe(0)

    const hubStore = openHubStore({ path: join(stateDir, 'hub.sqlite') })
    const r = await rig({ store: raw, unfilled: true, hubOver: { hubStore }, betaThreads: [], venusThreads: [], issues: [], epic: false })

    const row = await until(() => findRow(r, keyOf(ISSUE)), (found) => found !== undefined)
    expect(row?.key).toBe(keyOf(ISSUE))
  })

  it('a running hub serves the row of an issue the command wrote afterwards, with no restart', async () => {
    const stateDir = tmpDir('mirror-sync-hub-')
    const raw = createMemoryStateStore()
    const hubStore = openHubStore({ path: join(stateDir, 'hub.sqlite') })
    const r = await rig({ store: raw, unfilled: true, hubOver: { hubStore }, betaThreads: [], venusThreads: [], issues: [], epic: false })
    expect(await findRow(r, keyOf(ISSUE))).toBeUndefined()

    expect(await runMirrorSync(['sync', REPO], syncIo(stateDir))).toBe(0)

    const row = await until(() => findRow(r, keyOf(ISSUE)), (found) => found !== undefined)
    expect(row?.key).toBe(keyOf(ISSUE))
  })
})
