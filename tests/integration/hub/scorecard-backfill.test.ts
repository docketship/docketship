// docketship#4162: `POST /api/scorecard:backfill` re-reads each open PR row through the hub's own GitHub read-back, so `ext.humanCommits` lands through the hub process that holds the rows
// and `onCommit` fires there. The store is a real in-memory SQLite database; GitHub answers from a fake `gh`.
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { createHubApp } from '../../../packages/hub/src/app.ts'
import { createHubGithub, type HubGithubOptions } from '../../../packages/hub/src/github.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.ts'
import type { FetchResult } from '../../../src/producer/issue-graph/fetch.ts'
import { humanCommitsOf } from '../../../src/producer/pr-graph/human-commits.ts'
import type { OpenPr, RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const commits = (authors: string[][]): string =>
  JSON.stringify({ data: { repository: { pullRequest: { commits: { totalCount: authors.length, nodes: authors.map((logins) => ({ commit: { authors: { nodes: logins.map((login) => ({ user: { login } })) } } })) } } } } })

const openPr = (number: number): OpenPr => ({
  number, title: `pr ${number}`, url: `https://github.com/${REPO}/pull/${number}`, isDraft: false, mergeable: 'MERGEABLE', baseRef: 'develop', headRef: `story/${number}`, headSha: `sha${number}`,
  labels: [], closingIssues: [], checks: 'success', createdAt: '2026-11-04T10:00:00Z', body: '', reviewDecision: null, files: [], filesTruncated: false,
})

const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_token', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'ghs_token', expiresAt: Date.parse('2026-11-27T00:00:00Z'), cached: false }) }

/** A hub whose sync seeds PRs 20 and 21 with no human commit count (rows written before #4094), and whose single-PR read counts commits through the real `humanCommitsOf`. */
async function setup(options: { failPr?: number } = {}) {
  const hubStore = openHubStore({ path: ':memory:' })
  const asked: number[] = []
  const commitAnswers = new Map<number, string>([[20, commits([['dana-dev'], ['dana-dev', 'claude']])], [21, commits([['claude']])]])
  const readPr: NonNullable<HubGithubOptions['readPr']> = async (repo, held, number, gh) => {
    if (number === options.failPr) throw new Error('GitHub answered 502')
    const prior = held.work.prs.find((pr) => pr.number === number)
    if (prior === undefined) return held
    const counted = await humanCommitsOf(repo, { number, headRefOid: prior.headSha }, { run: async (args, opts) => { asked.push(number); void gh; void opts; void args; return { stdout: commitAnswers.get(number) ?? commits([]), stderr: '' } } }, prior)
    return { ...held, work: { ...held.work, prs: held.work.prs.map((pr) => (pr.number === number ? { ...pr, ...counted } : pr)) } }
  }
  const github = createHubGithub({
    store: createMemoryStateStore(),
    gh: { run: async () => ({ stdout: '{}', stderr: '' }) },
    broker,
    repos: [REPO],
    hubStore,
    readPr,
    readGraph: async (repo): Promise<FetchResult> => ({ graph: { repo, defaultBranch: 'develop', issues: [] }, cost: { total: 1, requests: 1, remaining: 4999 } }),
    readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [openPr(20), openPr(21)], branches: [] }, pullsEtag: null, checkEtags: {} }),
  })
  await github.refreshRepo(REPO, { whole: true })
  const { server, base } = await listenHub(createHubApp({ token: TOKEN, version: 'test', github, hubStore } as unknown as Parameters<typeof createHubApp>[0]))
  servers.push(server)
  const post = (body: unknown, headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` }) =>
    fetch(`${base}/api/scorecard:backfill`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  return { hubStore, post, asked }
}

const humanCommitsOfRow = (hubStore: ReturnType<typeof openHubStore>, number: number): unknown => (hubStore.repoItem('prs', REPO, number)?.data as { ext?: { humanCommits?: number } } | undefined)?.ext?.humanCommits

describe('hub POST /api/scorecard:backfill (docketship#4162)', () => {
  it('writes ext.humanCommits on every open PR row through the hub process, and fires onCommit there', async () => {
    const { hubStore, post } = await setup()
    expect([20, 21].map((n) => humanCommitsOfRow(hubStore, n))).toEqual([undefined, undefined])
    const commitsSeen: string[][] = []
    hubStore.onCommit((commit) => commitsSeen.push([...commit.kinds]))
    const res = await post({})
    expect(res.status, await res.clone().text()).toBeLessThan(300)
    expect(await res.json()).toEqual({ read: 2, wrote: 2, dayRows: 0, failed: [] })
    expect([20, 21].map((n) => humanCommitsOfRow(hubStore, n))).toEqual([1, 0])
    expect(commitsSeen.flat()).toContain('prs')
  })

  it('answers the same counts on a second run and reads no commits again, since each row holds its count at its head sha', async () => {
    const { hubStore, post, asked } = await setup()
    await post({})
    const first = asked.length
    expect(first).toBe(2)
    const res = await post({})
    expect(await res.json()).toEqual({ read: 2, wrote: 2, dayRows: 0, failed: [] })
    expect(asked.length).toBe(first)
    expect([20, 21].map((n) => humanCommitsOfRow(hubStore, n))).toEqual([1, 0])
  })

  it('reads and writes nothing under dryRun', async () => {
    const { hubStore, post, asked } = await setup()
    const res = await post({ dryRun: true })
    expect(await res.json()).toEqual({ read: 2, wrote: 0, dayRows: 0, failed: [] })
    expect(asked).toEqual([])
    expect([20, 21].map((n) => humanCommitsOfRow(hubStore, n))).toEqual([undefined, undefined])
  })

  it('names a PR whose read failed, counts only the rows it wrote, and still writes the others', async () => {
    const { hubStore, post } = await setup({ failPr: 21 })
    const body = (await (await post({})).json()) as { read: number; wrote: number; failed: string[] }
    expect(body.read).toBe(2)
    expect(body.wrote).toBe(1)
    expect(body.failed).toHaveLength(1)
    expect(body.failed[0]).toContain('pr#21')
    expect([20, 21].map((n) => humanCommitsOfRow(hubStore, n))).toEqual([1, undefined])
  })

  it('answers 400 for a body with an unknown key and 401 without the bearer token', async () => {
    const { post } = await setup()
    expect((await post({ since: '14d' })).status).toBe(400)
    expect((await post({ sinceDays: 0 })).status).toBe(400)
    expect((await post({ until: 'soon' })).status).toBe(400)
    // The hub in this test keeps no day rows, so a window has nothing to write into.
    expect((await post({ sinceDays: 14 })).status).toBe(400)
    expect((await post({}, {})).status).toBe(401)
  })
})
