// #2765: a story whose `blocked` marker names a ref turns ready on the backfill that moves that ref from open to closed, with no delivery and no full check.
// #2739 covers the delivery half. A real hub over a memory store and an in-memory SQLite database serves the rows; `POST /api/system:refresh` runs the backfill over fake reads.
// No test spawns `gh` or T3: the runner, the token broker and the graph and work reads are fakes.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import type { FetchResult } from '../../../src/producer/issue-graph/fetch.ts'
import type { GraphIssue } from '../../../src/producer/issue-graph/schema.ts'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'

const TOKEN = 'test-token'
const REPO = 'Acme/App'
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_fake', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'ghs_fake', expiresAt: 9_999_999_999, cached: false }) }

const marker = (ref: string): string =>
  `<!-- docketship:status ${JSON.stringify({ status: 'blocked', reason: `WAITING ON ${ref} (thread t1)`, refs: [ref], confirmedAt: '2026-11-09T00:00:00Z' })} -->\nStory status. Docketship keeps this comment up to date.`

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
const blockedOn = (number: number, ref: string): MirrorIssue => issue(number, { comments: [{ id: 900 + number, author: 'docketship[bot]', body: marker(ref), createdAt: '2026-11-09T07:00:00Z' }] })

/** The graph read of a held issue, one hour older than the held copy, so the backfill keeps the held record (its comment authors) and moves only the marker refs. */
const olderGraphIssue = (held: MirrorIssue): GraphIssue => ({
  number: held.number, title: held.title, state: 'OPEN', stateReason: null, body: held.body, url: held.url, updatedAt: '2026-11-09T07:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: [], labelColors: {},
  parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [],
})

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Row {
  key: string
  state?: { facts?: { kind?: string } }
}
const rowsOf = async (hub: RunningHub): Promise<Row[]> => {
  const res = await fetch(`${hub.url}/api/rows?$limit=100&$sort[key]=1`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  expect(res.status).toBe(200)
  return ((await res.json()) as { data: Row[] }).data
}
const readsAs = async (hub: RunningHub, key: string): Promise<string | undefined> => (await rowsOf(hub)).find((row) => row.key === key)?.state?.facts?.kind
const until = async (check: () => Promise<boolean>): Promise<boolean> => {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return check()
}

/** A hub that holds the story blocked on `acme/lib#31` (open in the meta); the next graph read reports that ref as `refState`. */
async function startHub(refState: 'OPEN' | 'CLOSED') {
  const raw = createMemoryStateStore()
  const hubStore = openHubStore({ path: ':memory:' })
  const mirror = createHubMirrorStore(hubStore, () => undefined)
  const held = [epic(), blockedOn(7, 'acme/lib#31')]
  await mirror.saveIssues(REPO, held, held.map((i) => i.number), [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null, markerRefs: { 'acme/lib#31': 'open' } })
  const readGraph = async (repo: string): Promise<FetchResult> => ({
    graph: { repo, defaultBranch: 'develop', issues: held.map(olderGraphIssue), markerRefs: { 'acme/lib#31': refState } },
    cost: { total: 1, requests: 1, remaining: 4999 },
  })
  const readWork = async (repo: string): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} })
  const gh = { run: async () => ({ stdout: '{}', stderr: '' }) }
  // The hub's startup pass reads each repo once and opens a 60 s window; the test moves its clock past it before the refresh.
  let clock = Date.now()
  const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, hubStore, incrementalDerive: true, gh, broker, readGraph, readWork, now: () => clock })
  cleanups.push(() => hub.stop())
  const refresh = async (): Promise<void> => {
    clock += 120_000
    const res = await fetch(`${hub.url}/api/system:refresh`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ whole: true }) })
    expect(res.status).toBe(200)
  }
  return { hub, refresh }
}

describe('a backfill that moves a held marker ref (#2765)', () => {
  it('a refresh that moves the ref a story waits on from open to closed turns the story ready', async () => {
    const h = await startHub('CLOSED')
    expect(await readsAs(h.hub, 'story:Acme/App#7')).toBe('blocked')
    await h.refresh()
    expect(await until(async () => (await readsAs(h.hub, 'story:Acme/App#7')) === 'ready')).toBe(true)
  })

  it('a refresh that leaves the ref open leaves the story blocked', async () => {
    const h = await startHub('OPEN')
    await h.refresh()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(await readsAs(h.hub, 'story:Acme/App#7')).toBe('blocked')
  })
})
