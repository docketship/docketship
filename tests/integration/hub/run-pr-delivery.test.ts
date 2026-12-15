// docketship#3274: a story whose Run step names a PR the story does not close reads that PR's state from the mirror's meta, and a delivery that merges or closes the PR moves it with no backfill pass.
// A real hub over a memory store and an in-memory SQLite database serves the rows; a fake relay source hands it the deliveries. No test spawns `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.ts'
import type { DeliverySink, DeliverySource } from '../../../src/producer/runtime/deliveries.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'

const TOKEN = 'test-token'
const REPO = 'Acme/App'
const OTHER = 'Acme/Lib'

const issue = (number: number, extra: Partial<MirrorIssue> = {}): MirrorIssue => ({
  number,
  title: `Story ${number}`,
  state: 'open',
  stateReason: null,
  body: `## Done when\n\n- test: it works (${number})\n\n## Won't\n\n- nothing else\n\n## Related\n\n- none found: story related printed no candidates\n`,
  url: `https://github.com/acme/app/issues/${number}`,
  updatedAt: '2026-11-09T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }],
  comments: [],
  parent: { number: 1, state: 'open', labels: ['epic'] },
  ...extra,
})
const epic = (): MirrorIssue => ({ ...issue(1), title: 'EPIC: the loop', labels: [{ name: 'epic' }], parent: null, body: '## Done when\n- [ ] James: the day holds\n' })

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const until = async (check: () => Promise<boolean>): Promise<boolean> => {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return check()
}

async function startHub(seed: { issues: MirrorIssue[]; runPrs: NonNullable<MirrorMeta['runPrs']>; otherIssues?: MirrorIssue[] }) {
  const raw = createMemoryStateStore()
  const hubStore = openHubStore({ path: ':memory:' })
  const mirror = createHubMirrorStore(hubStore, () => undefined)
  const numbers = seed.issues.map((i) => i.number)
  await mirror.saveIssues(REPO, seed.issues, numbers, [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null, runPrs: seed.runPrs })
  const others = seed.otherIssues ?? []
  await mirror.saveIssues(OTHER, others, others.map((i) => i.number), [])
  await mirror.savePrs(OTHER, [], [], [])
  await mirror.saveMeta(OTHER, { repo: OTHER, defaultBranch: 'develop', etag: null })
  let sink: DeliverySink | undefined
  const source: DeliverySource = {
    connect: (s) => {
      sink = s
      s.connected([REPO, OTHER])
      return () => undefined
    },
  }
  const logs: string[] = []
  const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO, OTHER], log: (line) => logs.push(line), ledgerPollMs: 20, hubStore, incrementalDerive: true, source })
  cleanups.push(() => hub.stop())
  const deliver = (delivery: Parameters<DeliverySink['delivery']>[0]): void => sink?.delivery(delivery)
  return { hub, hubStore, mirror, logs, deliver }
}

const prClosed = (repo: string, number: number, merged: boolean) => ({
  id: `d-pr-${repo}-${number}-${merged}`,
  repo,
  event: 'pull_request',
  pr: number,
  updatedAt: '2026-11-09T12:00:00Z',
  state: {
    action: 'closed',
    pull_request: { number, title: `PR ${number}`, state: 'closed', draft: false, merged, head: { sha: 'abc1234', ref: `story/${number}` }, base: { ref: 'develop' }, updated_at: '2026-11-09T12:00:00Z', labels: [], body: '' },
  },
})
const runComment = (number: number, pr: number, repo = REPO): MirrorIssue['comments'][number] => ({
  id: 700 + number,
  author: 'docketship[bot]',
  body: `<!-- docketship:run ${JSON.stringify({ when: { kind: 'after-merge', pr, base: 'develop' }, where: { repo }, command: 'pulumi up', changes: 'a stack' })} -->`,
  createdAt: '2026-11-09T07:00:00Z',
})
const waiting = (number: number, pr: number, repo = REPO): MirrorIssue => issue(number, { comments: [runComment(number, pr, repo)] })

describe('a delivery that moves a PR a Run step names (#3274)', () => {
  it('a merged pull_request delivery moves the held state to merged, with its base, in every meta that holds the PR', async () => {
    const h = await startHub({ issues: [epic(), waiting(7, 40)], runPrs: { 'acme/app#40': { state: 'open', base: 'develop' } } })
    h.deliver(prClosed(REPO, 40, true))
    expect(await until(async () => (await h.mirror.loadMeta(REPO))?.runPrs?.['acme/app#40']?.state === 'merged')).toBe(true)
    expect((await h.mirror.loadMeta(REPO))?.runPrs?.['acme/app#40']).toEqual({ state: 'merged', base: 'develop' })
  })

  it('a PR closed without merging moves to closed; a reopened one moves back to open', async () => {
    const h = await startHub({ issues: [epic(), waiting(7, 40)], runPrs: { 'acme/app#40': { state: 'open', base: 'develop' } } })
    h.deliver(prClosed(REPO, 40, false))
    expect(await until(async () => (await h.mirror.loadMeta(REPO))?.runPrs?.['acme/app#40']?.state === 'closed')).toBe(true)
    h.deliver({ ...prClosed(REPO, 40, false), id: 'd-reopen', state: { action: 'reopened', pull_request: { ...prClosed(REPO, 40, false).state.pull_request, state: 'open' } } })
    expect(await until(async () => (await h.mirror.loadMeta(REPO))?.runPrs?.['acme/app#40']?.state === 'open')).toBe(true)
  })

  it('a delivery for a PR in another repo moves the story repo\'s held state', async () => {
    const h = await startHub({ issues: [epic(), waiting(7, 31, OTHER)], runPrs: { 'acme/lib#31': { state: 'open', base: 'develop' } } })
    h.deliver(prClosed(OTHER, 31, true))
    expect(await until(async () => (await h.mirror.loadMeta(REPO))?.runPrs?.['acme/lib#31']?.state === 'merged')).toBe(true)
  })

  it('a delivery for a PR no meta holds writes nothing', async () => {
    const h = await startHub({ issues: [epic(), waiting(7, 40)], runPrs: { 'acme/app#40': { state: 'open', base: 'develop' } } })
    h.deliver(prClosed(REPO, 41, true))
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect((await h.mirror.loadMeta(REPO))?.runPrs).toEqual({ 'acme/app#40': { state: 'open', base: 'develop' } })
  })
})

interface GateRow {
  key: string
  presentation?: { decision?: { run?: { gate: { open: boolean; label: string } } } }
}
const sectionOf = async (hub: RunningHub, key: string): Promise<string | undefined> => {
  const res = await fetch(`${hub.url}/api/rows?$limit=100`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  return ((await res.json()) as { data: Array<{ key: string; presentation?: { section?: string } }> }).data.find((row) => row.key === key)?.presentation?.section
}
const gateOf = async (hub: RunningHub, key: string): Promise<{ open: boolean; label: string } | undefined> => {
  const res = await fetch(`${hub.url}/api/rows?$limit=100`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  return ((await res.json()) as { data: GateRow[] }).data.find((row) => row.key === key)?.presentation?.decision?.run?.gate
}
const parkedWithRun = (number: number, pr: number): MirrorIssue => {
  const brief = '<!-- docketship:brief {} -->\n## For James\n\n- What: Run the stack.\n- Why James: aws.\n- Evidence: none.\n- Recommendation: Run it.\n- Options: Reply when done.'
  return issue(number, {
    labels: [{ name: 'story' }, { name: 'needs-decision' }],
    body: `## Done when\n\n- test: it works (${number})\n\n## Won't\n\n- nothing else\n\n## Related\n\n- none found: story related printed no candidates\n\n## Parked\n\n- Owner-only: spend\n  Run the stack?\n`,
    comments: [{ id: 800 + number, author: 'docketship[bot]', body: brief, createdAt: '2026-11-09T07:00:00Z' }, runComment(number, pr)],
  })
}

describe('a parked story whose Run step names a PR the story does not close (#3274)', () => {
  it('holds the card while the PR is open, and shows it with the gate open on the delivery that merges it', async () => {
    const h = await startHub({ issues: [epic(), parkedWithRun(8, 40)], runPrs: { 'acme/app#40': { state: 'open', base: 'develop' } } })
    // The story card waits while the PR is open; the PR's own card asks for the merge.
    expect(await sectionOf(h.hub, 'story:Acme/App#8')).toBe('waiting')
    h.deliver(prClosed(REPO, 40, true))
    expect(await until(async () => (await gateOf(h.hub, 'story:Acme/App#8'))?.open === true)).toBe(true)
  })

  it('keeps the gate closed, with the closed label, when the PR closes without merging', async () => {
    const h = await startHub({ issues: [epic(), parkedWithRun(8, 40)], runPrs: { 'acme/app#40': { state: 'open', base: 'develop' } } })
    h.deliver(prClosed(REPO, 40, false))
    expect(await until(async () => (await gateOf(h.hub, 'story:Acme/App#8'))?.label === '#40 closed without merging; this step cannot run')).toBe(true)
  })
})
