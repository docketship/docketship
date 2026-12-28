// #2103: the hub's `rows` service applies the viewer rewrite the bridge applies (`forViewer(row, addresseeOf(...), viewer)`). No test spawns `gh`; the viewer is injected.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import type { Viewer } from '../../../src/core/addressee.js'
import { DEFAULT_REPO_POLICY, type PolicySnapshot, type Row } from '../../../src/core/model.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorMeta, MirrorPr } from '../../../src/github-mirror/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const NOW = new Date('2026-11-05T12:00:00.000Z')
const auth = { Authorization: `Bearer ${TOKEN}` }
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
/** A PR whose checks failed, authored by another human: `pr-red`, need `fix`, addressed to its author. */
const PRS: MirrorPr[] = [{ number: 40, title: 'feat: red', state: 'open', draft: false, baseRef: 'develop', headRef: 'story/7-red', headSha: 'a'.repeat(40), updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'failure', ext: { url: `https://github.com/${REPO}/pull/40`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: [], filesTruncated: false, author: 'dana-dev', authorIsBot: false } }]
const PR_KEY = `pr:${REPO}#40`

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const hub = async (viewer: () => Viewer | null, over: { prs?: MirrorPr[]; policy?: PolicySnapshot } = {}) => {
  const state = createMemoryStateStore()
  const mirrorStore = createStateStoreMirrorStore({ store: state })
  const prs = over.prs ?? PRS
  await mirrorStore.saveIssues(REPO, [], [], [])
  await mirrorStore.savePrs(REPO, [...prs], prs.map((p) => p.number), [])
  await mirrorStore.saveMeta(REPO, META)
  const github = createHubGithub({ store: state, repos: [REPO] })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const policy = over.policy ?? { repos: {} }
  const app = createHubApp({ token: TOKEN, version: '1', github, link, rows: { now: () => NOW, viewer, policy: () => policy } })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return base
}

const prRow = async (base: string): Promise<Row | undefined> => {
  const res = await fetch(`${base}/api/rows?kind=pr&$limit=100`, { headers: auth })
  expect(res.status).toBe(200)
  return ((await res.json()) as { data: Row[] }).data.find((row) => row.key === PR_KEY)
}

describe('hub rows service viewer (#2103)', () => {
  it('moves a PR in fix by another human to waiting for the viewer, labelled with the author', async () => {
    const row = await prRow(await hub(() => ({ login: 'example-owner', role: 'maintainer' })))
    expect(row?.presentation.section).toBe('waiting')
    expect(row?.presentation.label).toBe('Waiting on dana-dev')
  })

  it('leaves the row in needs-you for its author, and when no viewer resolves', async () => {
    expect((await prRow(await hub(() => ({ login: 'Dana-Dev', role: 'member' }))))?.presentation.section).toBe('needs-you')
    expect((await prRow(await hub(() => null)))?.presentation.section).toBe('needs-you')
  })

  it('serves the rewrite for a new viewer after the viewer changes', async () => {
    let viewer: Viewer | null = { login: 'dana-dev', role: 'member' }
    const base = await hub(() => viewer)
    expect((await prRow(base))?.presentation.section).toBe('needs-you')
    viewer = { login: 'example-owner', role: 'maintainer' }
    expect((await prRow(base))?.presentation.section).toBe('waiting')
  })

  it('moves a PR carrying an active approvals gate label out of the maintainer inbox to the gate reviewers', async () => {
    const gatedPr: MirrorPr = { ...PRS[0]!, labels: [{ name: 'needs-alice' }], ext: { ...PRS[0]!.ext!, author: 'example-owner' } }
    const policy: PolicySnapshot = {
      repos: {
        [REPO]: {
          ...DEFAULT_REPO_POLICY,
          approvals: [{ id: 'domain-review', stage: 'pr', paths: [], labels: ['needs-alice'], reviewers: ['alice-dev'], clearedBy: 'label:domain-cleared', nudgeAfterMs: null, blocksStart: false, blocksMerge: true }],
        },
      },
    }
    const maintainerBase = await hub(() => ({ login: 'example-owner', role: 'maintainer' }), { prs: [gatedPr], policy })
    const forMaintainer = await prRow(maintainerBase)
    expect(forMaintainer?.presentation.section).toBe('waiting')
    expect(forMaintainer?.presentation.label).toBe('Waiting on alice-dev')

    const reviewerBase = await hub(() => ({ login: 'alice-dev', role: 'member' }), { prs: [gatedPr], policy })
    const forReviewer = await prRow(reviewerBase)
    expect(forReviewer?.presentation.section).toBe('needs-you')
  })

  it('moves a red PR whose closing story carries an uncleared domain/* approval gate to the gate reviewers', async () => {
    const state = createMemoryStateStore()
    const mirrorStore = createStateStoreMirrorStore({ store: state })
    const closingIssue = {
      number: 99,
      title: 'Physics change',
      state: 'open' as const,
      stateReason: null,
      body: '## Done when\n- [ ] ok\n',
      url: `https://github.com/${REPO}/issues/99`,
      updatedAt: '2026-11-04T08:00:00Z',
      createdAt: '2026-11-01T08:00:00Z',
      labels: [{ name: 'domain/physics', color: '5319E7' }],
      comments: [],
    }
    const redPr: MirrorPr = { ...PRS[0]!, labels: [], ext: { ...PRS[0]!.ext!, author: 'example-owner', closingIssues: [99] } }
    await mirrorStore.saveIssues(REPO, [closingIssue], [99], [])
    await mirrorStore.savePrs(REPO, [redPr], [40], [])
    await mirrorStore.saveMeta(REPO, META)
    const github = createHubGithub({ store: state, repos: [REPO] })
    const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
    const policy: PolicySnapshot = {
      repos: {
        [REPO]: {
          ...DEFAULT_REPO_POLICY,
          approvals: [{ id: 'domain-signoff', stage: 'story', paths: [], labels: ['domain/*'], reviewers: ['alice-dev'], clearedBy: 'label:domain-reviewed', nudgeAfterMs: null, blocksStart: false, blocksMerge: false }],
        },
      },
    }
    const app = createHubApp({ token: TOKEN, version: '1', github, link, rows: { now: () => NOW, viewer: () => ({ login: 'example-owner', role: 'maintainer' }), policy: () => policy } })
    const { server, base } = await listenHub(app)
    servers.push(server)
    const row = await prRow(base)
    expect(row?.presentation.section).toBe('waiting')
    expect(row?.presentation.label).toBe('Waiting on alice-dev')
  })
})
