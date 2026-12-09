// docketship#4552: the PR snapshot's `checks` (the full read, `toOpenPr` in src/producer/pr-graph/fetch.ts) and the merge lane's own check read (`checksProblem` in src/github-writes/merge-pr.ts) read one head's contexts.
// The fixture is docketship/docketship#4537's head, whose `test-app` ran from 11:56Z to 12:09Z on 2026-11-27 while the lane tried the merge 13 times.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { collapseContexts } from '../../src/core/checks.js'
import { createMerger, MergeRefusedError } from '../../src/github-writes/merge-pr.js'
import { fetchPrWork, type RepoWorkHeld } from '../../src/producer/pr-graph/fetch.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { isMergeChecksRead, mergeChecksResponse } from '../helpers/merge-checks-gh.js'
import { isCommitsRead, NO_COMMITS_ANSWER } from '../helpers/fakes/pr-commits.js'

const REPO = 'docketship/docketship'
const NUMBER = 4537

interface Fixture {
  head: string
  contexts: Array<Record<string, unknown> & { name?: string; __typename: string }>
}
const fixture = JSON.parse(readFileSync(new URL('../fixtures/checks/pr-4537-head-rollup.json', import.meta.url), 'utf8')) as Fixture

/**
 * The head as it read while `test-app` ran: `test-app` has no conclusion and no end time, and the jobs that wait on it (`gate`, `tag`, `promote`, `release`, `release-merge`) have not started.
 * Everything else is as recorded, including the two runs of `check-pr-target` and `Validate PR title` (the later pair finished green in seconds, as an edit or label reruns them).
 */
const WAITING_ON = new Set(['gate', 'tag', 'promote', 'release', 'release-merge'])
const running = fixture.contexts
  .filter((c) => !WAITING_ON.has(String(c.name)))
  .map((c) => (c.name === 'test-app' ? { ...c, status: 'IN_PROGRESS', conclusion: null, completedAt: null } : c))

/** The check contexts each reader counts: one run per name (`collapseContexts`), with `clean-mac` left out. Both readers call it, so both name these. */
const COUNTED = ['Proof', 'Validate PR title', 'changes', 'check-pr-target', 'test-app', 'version']

const oneAnswer = (contexts: unknown[], state: string): string =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          number: NUMBER,
          title: 'PR',
          url: `https://github.com/${REPO}/pull/${NUMBER}`,
          state: 'OPEN',
          isDraft: false,
          mergeable: 'MERGEABLE',
          baseRefName: 'develop',
          headRefName: 'story/x',
          headRefOid: fixture.head,
          createdAt: '2026-11-27T11:30:00Z',
          body: '',
          reviewDecision: null,
          files: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ path: 'src/a.ts' }] },
          labels: { nodes: [] },
          closingIssuesReferences: { nodes: [] },
          commits: { nodes: [{ commit: { statusCheckRollup: { state, contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: contexts } } } }] },
        },
      },
    },
  })

const EMPTY_HELD: RepoWorkHeld = { work: { repo: REPO, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }

/** The snapshot's `checks` for the PR after a full read of one PR whose rollup holds `contexts` (GitHub's aggregate `state` rides along, as the real answer carries it). */
async function snapshotChecks(contexts: unknown[], state: string): Promise<string | undefined> {
  const gh = fakeGitHub({
    run: (args) => {
      if (isCommitsRead([...args])) return NO_COMMITS_ANSWER
      if (args[1] === 'graphql') return oneAnswer(contexts, state)
      if (args[1] === '-i') return 'HTTP/2.0 200 OK\r\nEtag: "c"\r\nContent-Type: application/json\r\n\r\n[]'
      throw new Error(`unrouted gh call: ${args.join(' ')}`)
    },
  })
  return (await fetchPrWork(REPO, EMPTY_HELD, NUMBER, gh)).work.prs[0]?.checks
}

/** The merge lane's verdict on the same contexts: `running` or `failing` when `mergeAtHead` refuses on them, `null` when it merges. */
async function mergeProblem(contexts: unknown[]): Promise<'running' | 'failing' | null> {
  const gh = fakeGitHub({
    run: (args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: fixture.head, baseRefName: 'develop', closingIssuesReferences: [] })
      }
      if (isMergeChecksRead([...args])) return mergeChecksResponse(fixture.head, contexts)
      if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: 'develop' } })
      return ''
    },
  })
  const merger = createMerger({ gh, reviewed: { get: () => undefined, has: () => false, mark: () => undefined } })
  try {
    await merger.mergeAtHead({ repo: REPO, number: NUMBER }, fixture.head)
    return null
  } catch (error) {
    if (!(error instanceof MergeRefusedError)) throw error
    return /still running/.test(error.message) ? 'running' : 'failing'
  }
}

describe('the snapshot and the merge lane read one head alike (#4552)', () => {
  it('counts the same contexts: the newest run per name, with no `clean-mac`', () => {
    expect(collapseContexts(fixture.contexts).map((c) => c.name).sort()).toEqual([...COUNTED, 'gate', 'promote', 'release', 'release-merge', 'tag'].sort())
    expect(collapseContexts(running).map((c) => c.name).sort()).toEqual(COUNTED)
  })

  it('reads the head running while `test-app` runs, in the snapshot and at the merge', async () => {
    expect(await snapshotChecks(running, 'PENDING')).toBe('pending')
    expect(await mergeProblem(running)).toBe('running')
  })

  it('reads the head running in the snapshot even when GitHub\'s aggregate has already said SUCCESS', async () => {
    expect(await snapshotChecks(running, 'SUCCESS')).toBe('pending')
  })

  it('reads the recorded head, with every run finished, green in the snapshot and at the merge', async () => {
    expect(await snapshotChecks(fixture.contexts, 'SUCCESS')).toBe('success')
    expect(await mergeProblem(fixture.contexts)).toBeNull()
  })
})
