// #1140, docketship#5592: `docketship mirror sync <owner/repo> [--force]` fills or refreshes the component mirror. Issues and PRs go to the hub store (`hub.sqlite` in the state directory), the mirror's meta
// and change log to the same file (docketship#5591). The test runs it against a real `hub.sqlite` in a temp directory and injected reads, so no `gh` call and no Redis is involved.
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openHubStore } from '../../src/adapters/hub-store.js'
import { runMirrorSync, type MirrorSyncIo } from '../../src/cli/commands/mirror-sync-cli.js'
import type { Config } from '../../src/config/config.js'
import type { FetchResult } from '../../src/producer/issue-graph/fetch.js'
import type { Graph, GraphIssue } from '../../src/producer/issue-graph/schema.js'
import type { OpenPr, RepoWorkHeld } from '../../src/producer/pr-graph/fetch.js'
import { testConfig } from '../helpers/config.js'
import { tmpDir } from '../helpers/tmp.js'
import { fakeGitHub } from '../helpers/fakes/github.js'

const REPO = 'acme/app'

const config = (stateDir = '/tmp/state'): Config =>
  testConfig({
    environments: [],
    prefsPath: '/tmp/prefs.json',
    registryPath: '/tmp/projects.json',
    stateDir,
  })

const graphIssue = (number: number): GraphIssue => ({
  number,
  title: `Issue ${number}`,
  state: 'OPEN',
  stateReason: null,
  body: 'body',
  url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-10-29T12:00:00Z',
  labels: [],
  parent: null,
  blockedBy: { total: 0, nodes: [] },
  comments: [],
  prs: [],
})

const openPr = (number: number): OpenPr => ({
  number,
  title: `PR ${number}`,
  url: `https://github.com/${REPO}/pull/${number}`,
  isDraft: false,
  mergeable: 'MERGEABLE',
  baseRef: 'develop',
  headRef: `branch-${number}`,
  headSha: 'b'.repeat(40),
  labels: [],
  closingIssues: [],
  checks: 'pending',
  createdAt: '2026-10-29T11:00:00Z',
  body: '',
  reviewDecision: null,
  files: [],
  filesTruncated: false,
})

function setup(over: Partial<MirrorSyncIo> = {}) {
  const stateDir = tmpDir('mirror-sync-')
  const hubPath = join(stateDir, 'hub.sqlite')
  let reads = 0
  const out: string[] = []
  const err: string[] = []
  const io: MirrorSyncIo = {
    openHub: (path) => {
      expect(path).toBe(hubPath)
      return openHubStore({ path })
    },
    gh: fakeGitHub({ run: async () => {
      throw new Error('the test never runs gh')
    } }),
    readGraph: async (repo: string): Promise<FetchResult> => {
      reads += 1
      const graph: Graph = { repo, defaultBranch: 'develop', issues: [graphIssue(1), graphIssue(2)] }
      return { graph, cost: { total: 1, requests: 1, remaining: 4999 } }
    },
    readWork: async (repo: string): Promise<RepoWorkHeld> => {
      reads += 1
      return { work: { repo, defaultBranch: 'develop', prs: [openPr(7)], branches: [] }, pullsEtag: 'p-1', checkEtags: {} }
    },
    loadConfig: () => config(stateDir),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ...over,
  }
  return { hubPath, reads: () => reads, out, err, io }
}

describe('docketship mirror sync (#1140)', () => {
  it('writes the issues and PRs to hub.sqlite in the state directory, and the meta and change log to the same file', async () => {
    const h = setup()
    expect(await runMirrorSync(['sync', REPO], h.io)).toBe(0)
    const hub = openHubStore({ path: h.hubPath, readOnly: true })
    expect(hub.listRepo('issues', REPO).map((row) => row.number)).toEqual([1, 2])
    expect(hub.repoItem('issues', REPO, 1)?.data).toMatchObject({ number: 1, state: 'open' })
    expect(hub.listRepo('prs', REPO).map((row) => row.number)).toEqual([7])
    expect(hub.mirror.meta(REPO)).toEqual({ repo: REPO, defaultBranch: 'develop', etag: null })
    expect(hub.mirror.changesAfter(0).map((entry) => (entry.change as { kind: string }).kind)).toEqual(['issues', 'prs'])
    hub.close()
    expect(h.reads()).toBe(2)
    expect(h.out.join('')).toContain('backfilled 2 issues and 1 PRs')
  })

  it('reads nothing on a filled mirror, and --force reads again', async () => {
    const h = setup()
    await runMirrorSync(['sync', REPO], h.io)
    h.out.length = 0
    expect(await runMirrorSync(['sync', REPO], h.io)).toBe(0)
    expect(h.reads()).toBe(2)
    expect(h.out.join('')).toContain('--force')
    expect(await runMirrorSync(['sync', REPO, '--force'], h.io)).toBe(0)
    expect(h.reads()).toBe(4)
    expect(h.out.join('')).toContain('backfilled 2 issues and 1 PRs')
  })

  it('rejects a bad command line with the usage', async () => {
    const h = setup()
    expect(await runMirrorSync(['sync'], h.io)).toBe(2)
    expect(await runMirrorSync(['sync', 'not-a-repo'], h.io)).toBe(2)
    expect(await runMirrorSync(['sync', REPO, 'extra'], h.io)).toBe(2)
    expect(await runMirrorSync(['fill', REPO], h.io)).toBe(2)
    expect(h.err.join('')).toContain('usage: docketship mirror sync')
    expect(h.reads()).toBe(0)
  })
})
