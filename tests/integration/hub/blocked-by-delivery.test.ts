// #2983: GitHub adds a blocked-by relationship to a held issue with no delivery the hub can apply (or one the App never subscribed to). The next `issues` or `issue_comment`
// delivery for that issue carries no blockers, so the reducer keeps the held `blockedBy` and takes the payload's newer `updated_at`. A later cursor read then lists the issue at
// the time the mirror holds and does not read it. The hub reads the delivered issue alone, so its blockers arrive with the delivery. No test spawns `gh`: the runner, the token
// broker and the issue read are fakes.
import { describe, expect, it } from 'vitest'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue } from '../../../src/github-mirror/types.js'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import type { GitHubPort } from '../../../src/ports/types.js'
import type { FetchResult, IssueRead } from '../../../src/producer/issue-graph/fetch.js'
import type { GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'

const REPO = 'acme/app'
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_fake', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'ghs_fake', expiresAt: 9_999_999_999, cached: false }) }

const T0 = '2026-11-10T23:40:00Z'
const T1 = '2026-11-10T23:51:05Z'

const held = (number: number, updatedAt: string, extra: Partial<MirrorIssue> = {}): MirrorIssue => ({
  number, title: `Issue ${number}`, state: 'open', stateReason: null, body: '', url: `https://github.com/${REPO}/issues/${number}`, updatedAt, labels: [], comments: [], blockedBy: [], ...extra,
})

/** The picker's `GraphIssue` GitHub answers with once the relationship exists: `blockers` open issues in `blockedBy`, as the recorded `blockedBy(first:50)` response lists them. */
const graphIssue = (number: number, updatedAt: string, blockers: number[]): GraphIssue => ({
  number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: '', url: `https://github.com/${REPO}/issues/${number}`, updatedAt, createdAt: '2026-11-01T00:00:00Z', labels: [], labelColors: undefined,
  parent: null,
  blockedBy: { total: blockers.length, nodes: blockers.map((n) => ({ number: n, state: 'OPEN' as const, stateReason: null, repository: { nameWithOwner: REPO } })) },
  comments: [], prs: [],
}) as GraphIssue

const labeled = (number: number, updatedAt: string) => ({
  type: 'delivery', id: `d-labeled-${number}`, repo: REPO, event: 'issues',
  state: { action: 'labeled', issue: { number, title: `Issue ${number}`, state: 'open', html_url: `https://github.com/${REPO}/issues/${number}`, updated_at: updatedAt, labels: [{ name: 'snoozed' }] } },
})

const commented = (number: number, updatedAt: string) => ({
  type: 'delivery', id: `d-comment-${number}`, repo: REPO, event: 'issue_comment',
  state: { action: 'created', issue: { number, updated_at: updatedAt }, comment: { id: 501, body: 'snoozed until 2026-11-13', user: { login: 'example-owner' }, created_at: updatedAt } },
})

/** A hub whose mirror holds issues 7 and 8 with no blockers. GitHub's reader answers for 7 with `githubBlockers`, and every read is logged. */
async function setup(githubBlockers: number[], options: { readFails?: boolean } = {}) {
  const store = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store })
  await mirror.saveIssues(REPO, [held(7, T0), held(8, T0)], [7, 8], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  const issueReads: number[] = []
  const gh: Pick<GitHubPort, 'run'> = { run: async () => ({ stdout: '{}', stderr: '' }) }
  const github = createHubGithub({
    store, gh, broker, repos: [REPO], now: () => 1_000_000, cooldownMs: 0,
    readGraph: async (repo): Promise<FetchResult> => ({ graph: { repo, defaultBranch: 'develop', issues: [] }, cost: { total: 1, requests: 1, remaining: 4999 } }),
    readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
    readIssue: async (_repo, number): Promise<IssueRead> => {
      issueReads.push(number)
      if (options.readFails === true) throw new Error('GraphQL: 502')
      return { kind: 'issue', issue: graphIssue(number, T1, githubBlockers) }
    },
  })
  const blockersOf = async (number: number): Promise<number[]> => ((await mirror.loadIssues(REPO)).find((issue) => issue.number === number)?.blockedBy ?? []).map((blocker) => blocker.number)
  return { github, mirror, issueReads, blockersOf }
}

describe('a blocked-by relationship GitHub added after the last read reaches the hub with the next issue delivery (#2983)', () => {
  it('a labeled delivery for a held issue brings the blockers GitHub holds now', async () => {
    const h = await setup([3, 4])
    expect(await h.blockersOf(7)).toEqual([])
    await h.github.applyDelivery(labeled(7, T1))
    expect(h.issueReads).toEqual([7])
    expect(await h.blockersOf(7)).toEqual([3, 4])
  })

  it('a comment delivery for a held issue brings the blockers GitHub holds now', async () => {
    const h = await setup([3])
    await h.github.applyDelivery(commented(7, T1))
    expect(h.issueReads).toEqual([7])
    expect(await h.blockersOf(7)).toEqual([3])
  })

  it('a delivery for an issue with blockers keeps them when GitHub still lists them', async () => {
    const h = await setup([3])
    await h.mirror.saveIssues(REPO, [held(7, T0, { blockedBy: [{ number: 3, state: 'open' }] }), held(8, T0)], [7], [])
    await h.github.applyDelivery(labeled(7, T1))
    expect(await h.blockersOf(7)).toEqual([3])
  })

  it('a failed read leaves the delivery applied and the held blockers unchanged', async () => {
    const h = await setup([3], { readFails: true })
    await h.mirror.saveIssues(REPO, [held(7, T0, { blockedBy: [{ number: 2, state: 'open' }] }), held(8, T0)], [7], [])
    await h.github.applyDelivery(labeled(7, T1))
    const after = (await h.mirror.loadIssues(REPO)).find((issue) => issue.number === 7)
    expect(after?.updatedAt).toBe(T1)
    expect(after?.labels.map((label) => label.name)).toEqual(['snoozed'])
    expect(after?.blockedBy).toEqual([{ number: 2, state: 'open' }])
  })

  it('a delivery the held copy already covers reads nothing (the echo of the hub\'s own write)', async () => {
    const h = await setup([3])
    await h.mirror.saveIssues(REPO, [held(7, T1), held(8, T0)], [7], [])
    await h.github.applyDelivery(labeled(7, T1))
    expect(h.issueReads).toEqual([])
  })

  it('a delivery for a pull request comment reads nothing', async () => {
    const h = await setup([3])
    const onPr = commented(7, T1)
    ;(onPr.state.issue as Record<string, unknown>).pull_request = { url: 'https://api.github.com/repos/acme/app/pulls/7' }
    await h.github.applyDelivery(onPr)
    expect(h.issueReads).toEqual([])
  })

  it('a delivery for a closed issue reads nothing', async () => {
    const h = await setup([3])
    const closed = { ...labeled(7, T1), state: { action: 'closed', issue: { number: 7, title: 'Issue 7', state: 'closed', html_url: `https://github.com/${REPO}/issues/7`, updated_at: T1 } } }
    await h.github.applyDelivery(closed)
    expect(h.issueReads).toEqual([])
  })
})
