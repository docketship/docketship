// #4829: GitHub counts an open blocker in a repo the App cannot read in `issueDependenciesSummary`, and leaves it out of `blockedBy` and its `totalCount`. The hub's rows read that count.
// A real hub over a memory store and an in-memory SQLite database serves the rows. The fake `gh` answers with GitHub's own GraphQL shape, so the hub's real graph and issue reads parse it.
// No test spawns `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { OpenPr, RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'

const TOKEN = 'test-token'
const REPO = 'Acme/App'
const UPDATED = '2026-11-09T08:00:00Z'
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_fake', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'ghs_fake', expiresAt: 9_999_999_999, cached: false }) }

const storyBody = (number: number): string => `## Done when\n\n- test: it works (${number})\n\n## Won't\n\n- nothing else\n\n## Related\n\n- none found: story related printed no candidates\n`
const EPIC_BODY = '## Done when\n- [ ] owner: the day holds\n'

/** One issue as GitHub's GraphQL answers the App: `blockedBy` lists only what the token can read, `openBlockers` is the summary's count of every open blocker. */
const rawIssue = (number: number, openBlockers: number) => {
  const epic = number === 1
  return {
    number,
    title: epic ? 'EPIC: the loop' : `Story ${number}`,
    state: 'OPEN',
    stateReason: null,
    body: epic ? EPIC_BODY : storyBody(number),
    url: `https://github.com/${REPO}/issues/${number}`,
    updatedAt: UPDATED,
    createdAt: '2026-11-01T08:00:00Z',
    author: { login: 'example-owner', __typename: 'User' },
    authorAssociation: 'OWNER',
    labels: { nodes: (epic ? ['epic'] : ['story', 'approved']).map((name) => ({ name, color: '0e8a16' })) },
    parent: epic ? null : { number: 1, state: 'OPEN', labels: { nodes: [{ name: 'epic' }] } },
    subIssues: { nodes: epic ? [{ number: 7, title: 'Story 7', state: 'OPEN', body: storyBody(7), repository: { nameWithOwner: REPO } }] : [], pageInfo: { hasNextPage: false } },
    blockedBy: { totalCount: 0, nodes: [] },
    issueDependenciesSummary: { blockedBy: openBlockers },
    comments: { nodes: [] },
    closedByPullRequestsReferences: { nodes: [] },
  }
}

const rateLimit = { cost: 1, remaining: 4999 }

/** A fake `gh` over `openBlockers`, the summary count GitHub holds for story 7. It answers the whole read, the read of one issue and the cursor list, and records each query it is asked. */
function fakeGitHub(openBlockers: number) {
  const queries: string[] = []
  const gh: Pick<GitHubPort, 'run'> = {
    async run(args) {
      const joined = args.join(' ')
      // The cursor list names the newest held issue at the time the mirror holds: nothing changed on GitHub.
      if ((args.at(-1) ?? '').includes('/issues?since=')) return { stdout: `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify([{ number: 7, updated_at: UPDATED }])}`, stderr: '' }
      if (!joined.includes('api graphql')) return { stdout: '{}', stderr: '' }
      queries.push(joined)
      // GitHub answers a field only to a query that asks for it.
      const answer = (number: number, count: number) => {
        const { issueDependenciesSummary, ...rest } = rawIssue(number, count)
        return joined.includes('issueDependenciesSummary{blockedBy}') ? { ...rest, issueDependenciesSummary } : rest
      }
      if (joined.includes('issueOrPullRequest(number:$number)')) {
        const number = Number(args.find((arg) => arg.startsWith('number='))?.slice('number='.length))
        return { stdout: JSON.stringify({ data: { repository: { issueOrPullRequest: { __typename: 'Issue', ...answer(number, number === 7 ? openBlockers : 0) } }, rateLimit } }), stderr: '' }
      }
      if (joined.includes('open:issues(')) {
        const page = { nodes: [answer(1, 0), answer(7, openBlockers)], pageInfo: { hasNextPage: false, endCursor: null } }
        return { stdout: JSON.stringify({ data: { repository: { defaultBranchRef: { name: 'develop' }, open: page, closed: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } }, rateLimit } }), stderr: '' }
      }
      return { stdout: '{}', stderr: '' }
    },
  }
  return { gh, queries }
}

/** Issue `number` as the mirror held it before the hub read the summary: a graph read wrote its `ext`, and neither record carries a count of unlisted blockers. */
const heldBefore = (number: number): MirrorIssue => {
  const raw = rawIssue(number, 0)
  return {
    number,
    title: raw.title,
    state: 'open',
    stateReason: null,
    body: raw.body,
    url: raw.url,
    updatedAt: UPDATED,
    createdAt: raw.createdAt,
    labels: raw.labels.nodes,
    comments: [],
    parent: number === 1 ? null : { number: 1, state: 'open', labels: ['epic'] },
    blockedBy: [],
    ext: { prs: [], blockedBy: { total: 0, nodes: [] }, author: { login: 'example-owner', isBot: false, association: 'OWNER' } },
  }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Row {
  key: string
  state?: { facts?: { kind?: string; refs?: string[]; holds?: string[] } }
  presentation?: { label?: string }
}
const rowOf = async (hub: RunningHub, key: string): Promise<Row | undefined> => {
  const res = await fetch(`${hub.url}/api/rows?$limit=100&$sort[key]=1`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  expect(res.status).toBe(200)
  return ((await res.json()) as { data: Row[] }).data.find((row) => row.key === key)
}
const until = async (check: () => Promise<boolean>): Promise<boolean> => {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return check()
}
const STORY = `story:${REPO}#7`
const readsAs = async (hub: RunningHub): Promise<string | undefined> => (await rowOf(hub, STORY))?.state?.facts?.kind

/** A hub whose GitHub reads all go through the fake `gh`. `seeded` fills the mirror first, so the hub's reads are cursor reads. */
async function startHub(openBlockers: number, seeded: boolean, prs: OpenPr[] = []) {
  const raw = createMemoryStateStore()
  const hubStore = openHubStore({ path: ':memory:' })
  if (seeded) {
    const mirror = createHubMirrorStore(hubStore, () => undefined)
    const held = [heldBefore(1), heldBefore(7)]
    await mirror.saveIssues(REPO, held, [1, 7], [])
    await mirror.savePrs(REPO, [], [], [])
    await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  }
  const github = fakeGitHub(openBlockers)
  const readWork = async (repo: string): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs, branches: [] }, pullsEtag: null, checkEtags: {} })
  // The hub's startup pass reads each repo once and opens a 60 s window; a test moves this clock before it asks for another read.
  let clock = Date.now()
  const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, hubStore, incrementalDerive: true, gh: github.gh, broker, readWork, now: () => clock })
  cleanups.push(() => hub.stop())
  const refresh = async (afterMs: number): Promise<void> => {
    clock += afterMs
    const res = await fetch(`${hub.url}/api/system:refresh`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(200)
  }
  return { hub, refresh, queries: github.queries }
}

describe('a blocker the GitHub App cannot read (#4829)', () => {
  it('a story whose summary counts an open blocker the list leaves out reads blocked in the rows', async () => {
    const h = await startHub(1, false)
    expect(await until(async () => (await readsAs(h.hub)) === 'blocked')).toBe(true)
    const row = await rowOf(h.hub, STORY)
    expect(row?.state?.facts?.refs).toEqual([])
    expect(row?.presentation?.label).toBe('Blocked on an issue GitHub does not list')
  })

  it('a story whose summary counts no open blocker reads ready', async () => {
    const h = await startHub(0, false)
    expect(await until(async () => (await readsAs(h.hub)) === 'ready')).toBe(true)
  })

  it('a held issue stored before the change reads blocked after the next read, with no change on GitHub', async () => {
    const h = await startHub(1, true)
    await h.refresh(120_000)
    expect(await until(async () => (await readsAs(h.hub)) === 'blocked')).toBe(true)
  })

  it('a held issue is read again only once for the count', async () => {
    const h = await startHub(0, true)
    await h.refresh(120_000)
    const readsOfSeven = (): number => h.queries.filter((query) => query.includes('issueOrPullRequest(number:$number)') && query.includes('number=7')).length
    expect(await until(async () => readsOfSeven() === 1)).toBe(true)
    await h.refresh(120_000)
    expect(readsOfSeven()).toBe(1)
  })

  // #4847: the PR row's hold names the issue the blocker blocks, because the blocker itself has no ref.
  it('a PR that closes a story with an unlisted blocker reads held in the rows, and the hold names the story', async () => {
    const closing: OpenPr = {
      number: 40, title: 'PR 40', url: `https://github.com/${REPO}/pull/40`, isDraft: false, mergeable: 'MERGEABLE', baseRef: 'develop', headRef: 'story/7-the-story',
      headSha: '40'.padEnd(40, 'a'), labels: [], closingIssues: [7], checks: 'success', createdAt: '2026-11-04T10:00:00Z', body: 'Closes #7', reviewDecision: null, files: ['src/a.ts'], filesTruncated: false,
    }
    const h = await startHub(1, false, [closing])
    const holdsOf = async (): Promise<string[] | undefined> => (await rowOf(h.hub, `pr:${REPO}#40`))?.state?.facts?.holds
    expect(await until(async () => (await holdsOf())?.some((hold) => hold.includes('GitHub does not list')) === true)).toBe(true)
    expect((await holdsOf())?.filter((hold) => hold.startsWith('blocked by'))).toEqual([`blocked by an issue GitHub does not list (it blocks ${REPO}#7)`])
  })
})
