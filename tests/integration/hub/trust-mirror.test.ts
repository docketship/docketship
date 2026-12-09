// docketship#3377: the hub's mirror keeps each issue's `authorAssociation`, so a repo member's story is not held as `untrusted-author`.
// Repro: a story whose author is a MEMBER (not the repo owner, not in `trusted_authors`) is written to the mirror as the graph read held it,
// read back through the hub's rows, and must read ready. No test spawns `gh` or T3: the hub serves rows over a memory store and an in-memory SQLite database.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { graphIssueToMirror } from '../../../src/github-mirror/adapters/picker.ts'
import type { GraphIssue } from '../../../src/producer/issue-graph/schema.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import type { DeliverySink, DeliverySource } from '../../../src/producer/runtime/deliveries.ts'

const TOKEN = 'test-token'
const REPO = 'Acme/App'
const body = '## Done when\n\n- test: it works\n\n## Won\'t\n\n- nothing else\n\n## Related\n\n- none found: story related printed no candidates\n'

const story = (association: string): GraphIssue => ({
  number: 7,
  title: 'Story 7',
  state: 'OPEN',
  stateReason: null,
  body,
  url: 'https://github.com/acme/app/issues/7',
  updatedAt: '2026-11-13T08:00:00Z',
  createdAt: '2026-11-13T07:00:00Z',
  labels: ['story'],
  parent: { number: 1, state: 'OPEN', labels: ['epic'] },
  blockedBy: { total: 0, nodes: [] },
  comments: [],
  prs: [],
  author: { login: 'example-member', isBot: false, association },
  approvedBy: null,
})
const epic: GraphIssue = { ...story('OWNER'), number: 1, title: 'EPIC: the loop', url: 'https://github.com/acme/app/issues/1', labels: ['epic'], parent: null, body: '## Done when\n- [ ] James: the day holds\n' }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Facts = { kind?: string; why?: { code?: string } } | undefined
const edited = (association: string) => ({
  id: `d-edited-${association}`,
  repo: REPO,
  event: 'issues',
  updatedAt: '2026-11-13T09:00:00Z',
  state: {
    action: 'edited',
    issue: {
      number: 7, title: 'Story 7 (edited)', state: 'open', state_reason: null, body, html_url: 'https://github.com/acme/app/issues/7',
      updated_at: '2026-11-13T09:00:00Z', created_at: '2026-11-13T07:00:00Z', closed_at: null, labels: [{ name: 'story' }],
      user: { login: 'example-member', type: 'User' }, author_association: association,
    },
    sender: { login: 'example-member', type: 'User' },
  },
})

async function rowFacts(issues: GraphIssue[], deliver?: ReturnType<typeof edited>): Promise<Facts> {
  const raw = createMemoryStateStore()
  const hubStore = openHubStore({ path: ':memory:' })
  const mirror = createHubMirrorStore(hubStore, () => undefined)
  await mirror.saveIssues(REPO, issues.map(graphIssueToMirror), issues.map((i) => i.number), [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  let sink: DeliverySink | undefined
  const source: DeliverySource = { connect: (s) => { sink = s; s.connected([REPO]); return () => undefined } }
  const hub: RunningHub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, hubStore, incrementalDerive: true, source })
  cleanups.push(() => hub.stop())
  if (deliver !== undefined) {
    sink?.delivery(deliver)
    await new Promise((resolve) => setTimeout(resolve, 600))
  }
  const res = await fetch(`${hub.url}/api/rows?$limit=100&$sort[key]=1`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  expect(res.status).toBe(200)
  const rows = ((await res.json()) as { data: Array<{ key: string; state?: { facts?: { kind?: string; why?: { code?: string } } } }> }).data
  return rows.find((r) => r.key === 'story:Acme/App#7')?.state?.facts
}

describe('docketship#3377: the mirror keeps the author association of an issue', () => {
  it('reads a MEMBER-authored story as ready, not held as untrusted-author', async () => {
    expect(await rowFacts([epic, story('MEMBER')])).toMatchObject({ kind: 'ready' })
  })

  it('keeps a MEMBER-authored story ready after an issues.edited webhook for it', async () => {
    expect(await rowFacts([epic, story('MEMBER')], edited('COLLABORATOR'))).toMatchObject({ kind: 'ready' })
  })

  it('reads a MEMBER story ready when its cached record carries the author but no association (written before #3347)', async () => {
    // A mirror record a graph read wrote before #3347: `ext.author` has the login and no `association`. Nothing in the hub re-reads it.
    const legacy = { ...story('MEMBER'), author: { login: 'example-member', isBot: false } }
    const facts = await rowFacts([epic, legacy])
    expect(facts?.why?.code).not.toBe('untrusted-author')
    expect(facts).toMatchObject({ kind: 'ready' })
  })

  it('still holds a NONE-authored story as untrusted-author', async () => {
    expect(await rowFacts([epic, story('NONE')])).toMatchObject({ kind: 'held', why: { code: 'untrusted-author' } })
  })
})
