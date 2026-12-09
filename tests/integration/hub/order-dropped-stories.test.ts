// docketship#5050: an epic record stored before the read carried each sub-issue's close reason is read again, so a dropped story closed as not planned leaves `GET /api/order/<repo>`'s done list.
// A real hub over a memory store and an in-memory SQLite database serves the order. The fake `gh` answers with GitHub's own GraphQL shape. No test spawns `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'

const TOKEN = 'test-token'
const REPO = 'Acme/App'
const UPDATED = '2026-11-09T08:00:00Z'
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_fake', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'ghs_fake', expiresAt: 9_999_999_999, cached: false }) }
const BODY = '## Done when\n\n- test: it works\n'

/** The epic as GitHub's GraphQL answers it: #8 closed as completed and #9 closed as not planned, both long gone from the mirror. A query that does not ask for the reason gets none. */
const rawEpic = (asksReason: boolean) => {
  const child = (number: number, state: 'OPEN' | 'CLOSED', stateReason: string | null) => ({ number, title: `Story ${number}`, state, ...(asksReason ? { stateReason } : {}), body: BODY, repository: { nameWithOwner: REPO } })
  return {
    number: 1, title: 'EPIC: the loop', state: 'OPEN', stateReason: null, body: BODY, url: `https://github.com/${REPO}/issues/1`, updatedAt: UPDATED, createdAt: '2026-11-01T08:00:00Z',
    author: { login: 'example-owner', __typename: 'User' }, authorAssociation: 'OWNER', labels: { nodes: [{ name: 'epic', color: '0e8a16' }] }, parent: null,
    subIssues: { nodes: [child(7, 'OPEN', null), child(8, 'CLOSED', 'COMPLETED'), child(9, 'CLOSED', 'NOT_PLANNED')], pageInfo: { hasNextPage: false } },
    blockedBy: { totalCount: 0, nodes: [] }, issueDependenciesSummary: { blockedBy: 0 }, comments: { nodes: [] }, closedByPullRequestsReferences: { nodes: [] },
  }
}

const fakeGh: Pick<GitHubPort, 'run'> = {
  async run(args) {
    const joined = args.join(' ')
    // Nothing changed on GitHub: the cursor list names the held epic at the time the mirror holds.
    if ((args.at(-1) ?? '').includes('/issues?since=')) return { stdout: `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify([{ number: 1, updated_at: UPDATED }])}`, stderr: '' }
    if (!joined.includes('api graphql') || !joined.includes('issueOrPullRequest(number:$number)')) return { stdout: '{}', stderr: '' }
    const asksReason = /subIssues\(first:100\)\{nodes\{[^}]*\bstateReason\b/.test(joined)
    return { stdout: JSON.stringify({ data: { repository: { issueOrPullRequest: { __typename: 'Issue', ...rawEpic(asksReason) } }, rateLimit: { cost: 1, remaining: 4999 } } }), stderr: '' }
  },
}

/** The epic as the mirror stored it before the change: its closed entries carry no close reason. */
const heldBefore: MirrorIssue = {
  number: 1, title: 'EPIC: the loop', state: 'open', stateReason: null, body: BODY, url: `https://github.com/${REPO}/issues/1`, updatedAt: UPDATED, createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'epic' }], comments: [], parent: null, blockedBy: [], unlistedBlockers: 0,
  subIssues: [7, 8, 9].map((number) => ({ number, title: `Story ${number}`, state: number === 7 ? ('open' as const) : ('closed' as const), body: BODY, labels: [], repo: REPO })),
  ext: { prs: [], blockedBy: { total: 0, nodes: [] }, author: { login: 'example-owner', isBot: false, association: 'OWNER' } },
}

let hub: RunningHub | undefined
afterEach(async () => {
  await hub?.stop()
  hub = undefined
})

describe('GET /api/order/<repo>: an epic stored without its close reasons (docketship#5050)', () => {
  it('is read again with no change on GitHub, and drops the story closed as not planned from the done list', async () => {
    const raw = createMemoryStateStore()
    const hubStore = openHubStore({ path: ':memory:' })
    const mirror = createHubMirrorStore(hubStore, () => undefined)
    await mirror.saveIssues(REPO, [heldBefore], [1], [])
    await mirror.savePrs(REPO, [], [], [])
    await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    const readWork = async (repo: string): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} })
    // The hub's startup pass reads each repo once and opens a 60 s window; the test moves this clock before it asks for another read.
    let clock = Date.now()
    hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, hubStore, incrementalDerive: true, gh: fakeGh, broker, readWork, now: () => clock })
    clock += 120_000
    const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
    expect((await fetch(`${hub.url}/api/system:refresh`, { method: 'POST', headers, body: '{}' })).status).toBe(200)
    const doneNumbers = async (): Promise<number[]> => {
      const res = await fetch(`${hub!.url}/api/order/${encodeURIComponent(REPO)}`, { headers })
      expect(res.status).toBe(200)
      const view = (await res.json()) as { epics: Record<string, { closed: Array<{ number: number }> }> }
      return Object.values(view.epics).flatMap((epic) => epic.closed.map((c) => c.number))
    }
    await expect.poll(doneNumbers, { timeout: 5000 }).toEqual([8])
  })
})
