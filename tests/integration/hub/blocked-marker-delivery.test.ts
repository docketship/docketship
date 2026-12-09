// #2739: a story whose `blocked` marker names a PR or an issue turns ready on the delivery that closes that ref, with no backfill pass and no clock pass.
// A real hub over a memory store and an in-memory SQLite database serves the rows; a fake relay source hands it the deliveries. No test spawns `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import type { DeliverySink, DeliverySource } from '../../../src/producer/runtime/deliveries.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'

const TOKEN = 'test-token'
const REPO = 'Acme/App'
const OTHER = 'Acme/Lib'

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

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Row {
  key: string
  state?: { kind?: string; facts?: { kind?: string; refs?: string[] } }
}
/** The disposition a story row reads: `blocked` with refs, or whatever the facts say otherwise. */
const readsAs = (row: Row): string | undefined => row.state?.facts?.kind
const rowsOf = async (hub: RunningHub): Promise<Row[]> => {
  const res = await fetch(`${hub.url}/api/rows?$limit=100&$sort[key]=1`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  expect(res.status).toBe(200)
  return ((await res.json()) as { data: Row[] }).data
}
const rowOf = async (hub: RunningHub, key: string): Promise<Row> => {
  const row = (await rowsOf(hub)).find((r) => r.key === key)
  if (row === undefined) throw new Error(`no row ${key}`)
  return row
}
const until = async (check: () => Promise<boolean>): Promise<boolean> => {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return check()
}

async function startHub(seed: { issues: MirrorIssue[]; markerRefs: Record<string, 'open' | 'closed' | null>; otherIssues?: MirrorIssue[] }) {
  const raw = createMemoryStateStore()
  const hubStore = openHubStore({ path: ':memory:' })
  const mirror = createHubMirrorStore(hubStore, () => undefined)
  const numbers = seed.issues.map((i) => i.number)
  await mirror.saveIssues(REPO, seed.issues, numbers, [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null, markerRefs: seed.markerRefs })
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
const issueClosed = (repo: string, number: number) => ({
  id: `d-issue-${repo}-${number}`,
  repo,
  event: 'issues',
  updatedAt: '2026-11-09T12:00:00Z',
  state: { action: 'closed', issue: { number, title: `Issue ${number}`, state: 'closed', state_reason: 'completed', body: '', html_url: `https://github.com/${repo}/issues/${number}`, updated_at: '2026-11-09T12:00:00Z', created_at: '2026-11-01T08:00:00Z', labels: [], comments: 0 } },
})

describe('a delivery that closes a blocked marker ref (#2739)', () => {
  it('a merged pull_request delivery for the PR a story waits on turns the story ready', async () => {
    const h = await startHub({ issues: [epic(), blockedOn(7, 'acme/app#9'), issue(8)], markerRefs: { 'acme/app#9': 'open' } })
    expect((await rowOf(h.hub, 'story:Acme/App#7')).state?.facts?.kind).toBe('blocked')
    h.deliver(prClosed(REPO, 9, true))
    expect(await until(async () => readsAs(await rowOf(h.hub, 'story:Acme/App#7')) === 'ready')).toBe(true)
    // Story 8 names no ref and stays as it was.
    expect(readsAs(await rowOf(h.hub, 'story:Acme/App#8'))).toBe('ready')
  })

  it('a merged pull_request delivery for a PR in another repo turns the story ready', async () => {
    const h = await startHub({ issues: [epic(), blockedOn(7, 'acme/lib#31')], markerRefs: { 'acme/lib#31': 'open' } })
    expect((await rowOf(h.hub, 'story:Acme/App#7')).state?.facts?.kind).toBe('blocked')
    h.deliver(prClosed(OTHER, 31, true))
    expect(await until(async () => readsAs(await rowOf(h.hub, 'story:Acme/App#7')) === 'ready')).toBe(true)
  })

  it('an issues closed delivery for the issue a story waits on turns the story ready', async () => {
    const h = await startHub({ issues: [epic(), blockedOn(7, 'acme/app#9'), issue(9)], markerRefs: {} })
    expect((await rowOf(h.hub, 'story:Acme/App#7')).state?.facts?.kind).toBe('blocked')
    h.deliver(issueClosed(REPO, 9))
    expect(await until(async () => readsAs(await rowOf(h.hub, 'story:Acme/App#7')) === 'ready')).toBe(true)
  })

  it('an issues closed delivery for an issue in another repo turns the story ready', async () => {
    const h = await startHub({ issues: [epic(), blockedOn(7, 'acme/lib#12')], markerRefs: { 'acme/lib#12': 'open' }, otherIssues: [issue(12)] })
    expect((await rowOf(h.hub, 'story:Acme/App#7')).state?.facts?.kind).toBe('blocked')
    h.deliver(issueClosed(OTHER, 12))
    expect(await until(async () => readsAs(await rowOf(h.hub, 'story:Acme/App#7')) === 'ready')).toBe(true)
  })

  it('a delivery that closes a ref no story names leaves the story blocked', async () => {
    const h = await startHub({ issues: [epic(), blockedOn(7, 'acme/app#9')], markerRefs: { 'acme/app#9': 'open' } })
    h.deliver(prClosed(REPO, 10, true))
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect((await rowOf(h.hub, 'story:Acme/App#7')).state?.facts?.kind).toBe('blocked')
  })
})
