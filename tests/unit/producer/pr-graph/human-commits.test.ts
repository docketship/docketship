// docketship#4094: a PR's `humanCommits` is the count of its commits whose GitHub `authors` list has no `claude` entry. The sync reads it in one
// single-PR query, only when the head sha moved, and it rides in the mirror record's `ext`, which the hub stores as the `prs` row.
import { describe, expect, it } from 'vitest'
import { openHubStore } from '../../../../src/adapters/hub-store.js'
import { openPrToMirror } from '../../../../src/github-mirror/adapters/picker.js'
import { humanCommitCount } from '../../../../src/producer/pr-graph/human-commits.js'
import { PR_COMMITS_QUERY } from '../../../../src/producer/pr-graph/query.js'
import { fetchPrWork, type RepoWorkHeld } from '../../../../src/producer/pr-graph/fetch.js'
import { fakeGitHub } from '../../../helpers/fakes/github.js'

const REPO = 'acme/widgets'
const HEAD = 'a'.repeat(40)

/** One commit as GitHub's `authors` connection lists it: a login per author, `null` for an author with no account. */
type Commit = Array<string | null>

const prNode = (number: number, headSha: string) => ({
  number,
  title: `PR ${number}`,
  url: `https://github.com/${REPO}/pull/${number}`,
  isDraft: false,
  mergeable: 'MERGEABLE',
  baseRefName: 'develop',
  headRefName: `story/${number}`,
  headRefOid: headSha,
  createdAt: '2026-11-20T11:00:00Z',
  body: '',
  reviewDecision: null,
  files: { totalCount: 1, nodes: [{ path: 'src/a.ts' }] },
  labels: { nodes: [] },
  closingIssuesReferences: { nodes: [] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
})

const commitsAnswer = (commits: Commit[]): string =>
  JSON.stringify({
    data: { repository: { pullRequest: { commits: { totalCount: commits.length, nodes: commits.map((authors) => ({ commit: { authors: { nodes: authors.map((login) => ({ user: login === null ? null : { login } })) } } })) } } } },
  })

/** `commitsAnswer` with one more commit, a merge, whose only author is a person. */
const withMergeCommit = (commits: Commit[]): string => {
  const answer = JSON.parse(commitsAnswer([...commits, ['dana-dev']])) as { data: { repository: { pullRequest: { commits: { nodes: Array<{ commit: Record<string, unknown> }> } } } } }
  answer.data.repository.pullRequest.commits.nodes.at(-1)!.commit.parents = { totalCount: 2 }
  return JSON.stringify(answer)
}

interface Fake {
  gh: ReturnType<typeof fakeGitHub>
  /** The queries sent, by name: `pr` reads the PR, `commits` reads its commit authors. */
  queries: string[]
}

function fake(number: number, headSha: string, commits: Commit[]): Fake {
  const queries: string[] = []
  const gh = fakeGitHub({
    run: async (args) => {
      if (args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? ''
        if (query === `query=${PR_COMMITS_QUERY}`) {
          queries.push('commits')
          return commitsAnswer(commits)
        }
        queries.push('pr')
        return JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN', ...prNode(number, headSha) } } } })
      }
      if (args[1] === '-i') return 'HTTP/2.0 200 OK\r\nEtag: "e"\r\nContent-Type: application/json\r\n\r\n[]'
      throw new Error(`unrouted gh call: ${args.join(' ')}`)
    },
  })
  return { gh, queries }
}

const empty = (): RepoWorkHeld => ({ work: { repo: REPO, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} })

/** The mirror record `fetchPrWork` makes of PR `number`, written to a hub store and read back as the hub's `prs` row. */
async function storedRow(f: Fake, number: number, held: RepoWorkHeld = empty()): Promise<{ data: { ext: Record<string, unknown> } }> {
  const next = await fetchPrWork(REPO, held, number, f.gh)
  const pr = next.work.prs.find((p) => p.number === number)
  if (pr === undefined) throw new Error('the PR was not read')
  const store = openHubStore({ path: ':memory:' })
  store.upsert('prs', [{ repo: REPO, number, data: openPrToMirror(pr) }])
  const row = store.repoItem('prs', REPO, number)
  store.close()
  return row as { data: { ext: Record<string, unknown> } }
}

describe('a PR row holds its human commit count (docketship#4094)', () => {
  it('counts the commit whose only author is the human, not the commits that list claude beside them', async () => {
    const f = fake(7, HEAD, [['dana-dev', 'claude'], ['dana-dev'], ['claude', 'dana-dev']])
    const row = await storedRow(f, 7)
    expect(row.data.ext.humanCommits).toBe(1)
  })

  it('counts 0 when every commit lists claude among its authors', async () => {
    const f = fake(8, HEAD, [['dana-dev', 'claude'], ['claude']])
    const row = await storedRow(f, 8)
    expect(row.data.ext.humanCommits).toBe(0)
  })

  it('counts a commit whose author has no GitHub account as human', async () => {
    const f = fake(9, HEAD, [[null], ['claude']])
    expect((await storedRow(f, 9)).data.ext.humanCommits).toBe(1)
  })

  it('reads the commits once for a head it already counted, and again when the head moves', async () => {
    const first = fake(7, HEAD, [['dana-dev']])
    const held = await fetchPrWork(REPO, empty(), 7, first.gh)
    expect(first.queries).toEqual(['pr', 'commits'])

    const same = fake(7, HEAD, [['dana-dev'], ['dana-dev']])
    const again = await fetchPrWork(REPO, held, 7, same.gh)
    expect(same.queries).toEqual(['pr'])
    expect(again.work.prs[0]?.humanCommits).toBe(1)

    const moved = fake(7, 'b'.repeat(40), [['dana-dev'], ['dana-dev']])
    const next = await fetchPrWork(REPO, again, 7, moved.gh)
    expect(moved.queries).toEqual(['pr', 'commits'])
    expect(next.work.prs[0]?.humanCommits).toBe(2)
  })

  it('leaves the count absent when the commit read fails, so the next read tries again', async () => {
    const gh = fakeGitHub({
      run: async (args) => {
        if (args[1] === 'graphql' && (args.find((a) => a.startsWith('query=')) ?? '') === `query=${PR_COMMITS_QUERY}`) throw new Error('HTTP 502')
        if (args[1] === 'graphql') return JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN', ...prNode(7, HEAD) } } } })
        return 'HTTP/2.0 200 OK\r\nEtag: "e"\r\n\r\n[]'
      },
    })
    const next = await fetchPrWork(REPO, empty(), 7, gh)
    expect(next.work.prs[0]?.humanCommits).toBeUndefined()
  })

  it('counts no merge commit: an agent merging the base branch lists no agent (docketship#4095)', () => {
    expect(humanCommitCount(JSON.parse(withMergeCommit([['dana-dev', 'claude']])))).toBe(0)
    expect(PR_COMMITS_QUERY).toContain('parents{totalCount}')
  })
})
