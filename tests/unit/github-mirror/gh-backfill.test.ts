// #1140: the gh backfill adapter maps what today's `fetchGraphAsync`/`fetchRepoWork` already return into the shapes the
// core backfiller saves. The reads are injected, so the test never runs `gh`; the real fetchers keep their own tests.
import { describe, expect, it } from 'vitest'
import { createGhBackfillSource } from '../../../src/github-mirror/adapters/gh-backfill.js'
import { graphIssueToMirror } from '../../../src/github-mirror/adapters/picker.js'
import type { MirrorIssue } from '../../../src/github-mirror/types.js'
import { fakeGitHub } from '../../helpers/fakes/github.js'
import type { FetchResult } from '../../../src/producer/issue-graph/fetch.js'
import type { GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import type { OpenPr, PushedBranch, RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'

const REPO = 'acme/app'

const graphIssue = (number: number): GraphIssue => ({
  number,
  title: `Issue ${number}`,
  state: 'OPEN',
  stateReason: null,
  body: 'body',
  url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-10-29T12:00:00Z',
  createdAt: '2026-10-01T00:00:00Z',
  labels: ['bug'],
  labelColors: { bug: 'ff0000' },
  parent: null,
  blockedBy: { total: 0, nodes: [] },
  comments: ['first'],
  prs: [],
})

const openPr = (number: number): OpenPr => ({
  number,
  title: `PR ${number}`,
  url: `https://github.com/${REPO}/pull/${number}`,
  isDraft: false,
  mergeable: 'MERGEABLE',
  baseRef: 'develop',
  headRef: `branch-${number}`,
  headSha: 'a'.repeat(40),
  labels: ['review'],
  closingIssues: [],
  checks: 'success',
  createdAt: '2026-10-29T11:00:00Z',
  body: '',
  reviewDecision: null,
  files: [],
  filesTruncated: false,
})

const fetchResult = (issues: GraphIssue[]): FetchResult => ({ graph: { repo: REPO, defaultBranch: 'develop', issues }, cost: { total: 1, requests: 1, remaining: 4999 } })
const workHeld = (prs: OpenPr[]): RepoWorkHeld => ({ work: { repo: REPO, defaultBranch: 'develop', prs, branches: [] }, pullsEtag: 'p-1', checkEtags: {} })

describe('createGhBackfillSource (#1140)', () => {
  it('maps a graph read into mirror issues, with the default branch and no etag', async () => {
    const source = createGhBackfillSource({ readGraph: async () => fetchResult([graphIssue(1)]), readWork: async () => workHeld([]) })
    expect(await source.issues(REPO)).toEqual({
      issues: [
        {
          number: 1,
          title: 'Issue 1',
          state: 'open',
          stateReason: null,
          body: 'body',
          url: `https://github.com/${REPO}/issues/1`,
          updatedAt: '2026-10-29T12:00:00Z',
          createdAt: '2026-10-01T00:00:00Z',
          labels: [{ name: 'bug', color: 'ff0000' }],
          comments: [{ id: null, body: 'first' }],
          parent: null,
          blockedBy: [],
          // #1180: the picker's own fields ride in `ext`, so a backfilled record rebuilds the whole `GraphIssue`.
          ext: { prs: [], blockedBy: { total: 0, nodes: [] } },
        },
      ],
      etag: null,
      defaultBranch: 'develop',
    })
  })

  it('maps a repo-work read into mirror open PRs', async () => {
    const source = createGhBackfillSource({ readGraph: async () => fetchResult([]), readWork: async () => workHeld([openPr(7)]) })
    expect(await source.prs(REPO)).toEqual([
      {
        number: 7,
        title: 'PR 7',
        state: 'open',
        draft: false,
        headSha: 'a'.repeat(40),
        headRef: 'branch-7',
        baseRef: 'develop',
        updatedAt: '2026-10-29T11:00:00Z',
        labels: [{ name: 'review' }],
        checks: 'success',
        ext: { url: `https://github.com/${REPO}/pull/7`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: [], filesTruncated: false },
      },
    ])
  })

  it('reads each repo with the runner it was built with', async () => {
    const repos: string[] = []
    const source = createGhBackfillSource({
      gh: fakeGitHub(),
      readGraph: async (repo) => {
        repos.push(`graph:${repo}`)
        return fetchResult([])
      },
      readWork: async (repo) => {
        repos.push(`work:${repo}`)
        return workHeld([])
      },
    })
    await source.issues('acme/one')
    await source.prs('acme/two')
    expect(repos).toEqual(['graph:acme/one', 'work:acme/two'])
  })

  // #2632: the since read. `changedIssues` is one `issues?since=` list on the REST pool, pull requests skipped; `issue` is one GraphQL issue read.
  it('lists the issues changed since a time with one issues?since= request, skipping pull requests', async () => {
    const gh = fakeGitHub({
      run: () =>
        `HTTP/2.0 200 OK\r\netag: "e1"\r\n\r\n${JSON.stringify([
          { number: 4, updated_at: '2026-10-29T13:00:00Z' },
          { number: 5, updated_at: '2026-10-29T13:05:00Z', pull_request: {} },
        ])}`,
    })
    const source = createGhBackfillSource({ gh })
    expect(await source.changedIssues?.(REPO, '2026-10-29T12:00:00Z')).toEqual([{ number: 4, updatedAt: '2026-10-29T13:00:00Z' }])
    expect(gh.runs).toHaveLength(1)
    expect(gh.runs[0]?.join(' ')).toContain(`repos/${REPO}/issues?since=2026-10-29T12%3A00%3A00Z&state=all`)
  })

  it('answers null when the list fills a page, so the repo is read whole', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, updated_at: '2026-10-29T13:00:00Z' }))
    const source = createGhBackfillSource({ gh: fakeGitHub({ run: () => `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(full)}` }) })
    expect(await source.changedIssues?.(REPO, '2026-10-29T12:00:00Z')).toBeNull()
  })

  it('reads one issue alone as a mirror issue, and null for a pull request or a missing number', async () => {
    const reads: Record<number, Awaited<ReturnType<NonNullable<Parameters<typeof createGhBackfillSource>[0]>['readIssue'] & {}>>> = {
      1: { kind: 'issue', issue: graphIssue(1) },
      2: { kind: 'pull-request' },
      3: { kind: 'gone' },
    }
    const source = createGhBackfillSource({ readIssue: async (_repo, number) => reads[number] ?? { kind: 'gone' } })
    expect((await source.issue?.(REPO, 1))?.number).toBe(1)
    expect(await source.issue?.(REPO, 2)).toBeNull()
    expect(await source.issue?.(REPO, 3)).toBeNull()
  })

  // #2646: the two reads a since read adds, on the same `gh` runner.
  describe('since-read companions (#2646)', () => {
    const blocked = (number: number, refs: string[]): MirrorIssue => ({
      ...graphIssueToMirror(graphIssue(number)),
      body: `<!-- conductor: ${JSON.stringify({ status: 'blocked', reason: 'waiting', refs })} -->`,
    })
    const isRefBatch = (args: readonly string[]): boolean => args.some((a) => a.startsWith('query=') && a.includes('issueOrPullRequest(number'))

    it('resolves the marker refs the held issues cannot answer in one batched request, lower-cased like a whole read', async () => {
      const gh = fakeGitHub({
        run: () => JSON.stringify({ data: { r0: { issueOrPullRequest: { __typename: 'Issue', state: 'CLOSED' } }, r1: null, rateLimit: { cost: 1, remaining: 50 } } }),
      })
      const source = createGhBackfillSource({ gh })
      const issues = [blocked(1, [`${REPO}#2`, 'acme/other#5', 'acme/gone#9']), graphIssueToMirror(graphIssue(2))]
      expect(await source.markerRefs?.(REPO, issues, 'develop')).toEqual({ 'acme/other#5': 'closed', 'acme/gone#9': null })
      expect(gh.runs).toHaveLength(1)
      expect(isRefBatch(gh.runs[0] ?? [])).toBe(true)
    })

    it('makes no request and answers an empty record when no held marker names an unresolved ref', async () => {
      const gh = fakeGitHub()
      const source = createGhBackfillSource({ gh })
      expect(await source.markerRefs?.(REPO, [graphIssueToMirror(graphIssue(1))], 'develop')).toEqual({})
      expect(gh.runs).toEqual([])
    })

    it('answers null when the ref batch fails, so the held refs stay', async () => {
      const source = createGhBackfillSource({ gh: fakeGitHub({}, 'down') })
      expect(await source.markerRefs?.(REPO, [blocked(1, ['acme/other#5'])], 'develop')).toBeNull()
    })

    it('(#3274) resolves the PRs open stories\' Run steps name in one batched request, as the meta holds them (lower-cased state, base)', async () => {
      const step = (pr: number): string => `<!-- docketship:run ${JSON.stringify({ when: { kind: 'after-merge', pr, base: 'develop' }, where: { repo: REPO }, command: 'pulumi up', changes: 'a stack' })} -->`
      const gh = fakeGitHub({ run: () => JSON.stringify({ data: { r0: { pullRequest: { state: 'MERGED', baseRefName: 'develop' } }, r1: { pullRequest: null }, rateLimit: { cost: 1, remaining: 50 } } }) })
      const source = createGhBackfillSource({ gh })
      const waiting = (number: number, pr: number): MirrorIssue => ({ ...graphIssueToMirror(graphIssue(number)), comments: [{ id: number, author: 'docketship[bot]', body: step(pr), createdAt: '2026-11-09T07:00:00Z' }] })
      expect(await source.runPrs?.(REPO, [waiting(1, 40), waiting(2, 41)], 'develop')).toEqual({ [`${REPO.toLowerCase()}#40`]: { state: 'merged', base: 'develop' }, [`${REPO.toLowerCase()}#41`]: null })
      expect(gh.runs).toHaveLength(1)
      expect(gh.runs[0]?.some((a) => a.startsWith('query=') && a.includes('pullRequest(number'))).toBe(true)
    })

    it('(#3274) makes no request when no story names a Run-step PR, and answers null when the batch fails', async () => {
      const gh = fakeGitHub()
      expect(await createGhBackfillSource({ gh }).runPrs?.(REPO, [graphIssueToMirror(graphIssue(1))], 'develop')).toEqual({})
      expect(gh.runs).toEqual([])
      const step = `<!-- docketship:run ${JSON.stringify({ when: { kind: 'after-merge', pr: 40, base: 'develop' }, where: { repo: REPO }, command: 'x', changes: 'y' })} -->`
      const waiting: MirrorIssue = { ...graphIssueToMirror(graphIssue(1)), comments: [{ id: 1, author: 'docketship[bot]', body: step, createdAt: '2026-11-09T07:00:00Z' }] }
      expect(await createGhBackfillSource({ gh: fakeGitHub({}, 'down') }).runPrs?.(REPO, [waiting], 'develop')).toBeNull()
    })

    it('lists the open issues and the issues updated since the window as numbers, pull requests left out', async () => {
      const gh = fakeGitHub({ run: (args) => (args.join(' ').includes('state=open') ? '1\n2\n' : '7\n') })
      const source = createGhBackfillSource({ gh })
      expect([...((await source.liveIssueNumbers?.(REPO, '2026-10-10T00:00:00.000Z')) ?? [])].sort()).toEqual([1, 2, 7])
      const joined = gh.runs.map((args) => args.join(' '))
      expect(joined).toHaveLength(2)
      expect(joined[0]).toContain('--paginate')
      expect(joined[0]).toContain(`repos/${REPO}/issues?state=open&per_page=100`)
      expect(joined[0]).toContain('select(.pull_request == null)')
      expect(joined[1]).toContain(`repos/${REPO}/issues?state=closed&since=2026-10-10T00%3A00%3A00.000Z&per_page=100`)
    })

    it('answers null when a list fails, so no held issue reads as gone', async () => {
      const source = createGhBackfillSource({ gh: fakeGitHub({}, 'down') })
      expect(await source.liveIssueNumbers?.(REPO, '2026-10-10T00:00:00.000Z')).toBeNull()
    })
  })
})

// docketship#425: the work read carries the repo's pushed branches, read once per work read from the repo's default branch.
describe('createGhBackfillSource work: pushed branches (#425)', () => {
  const branch: PushedBranch = { name: 'study/six-folders', sha: 'b'.repeat(40), author: 'reviewer-one', authorIsBot: false, lastCommitAt: '2026-12-17T10:00:00Z', ahead: 94, hasPr: false }

  it('returns the pushed branches the read found, asked for against the work read\'s default branch', async () => {
    const asked: Array<[string, string | null]> = []
    const source = createGhBackfillSource({ readGraph: async () => fetchResult([]), readWork: async () => workHeld([openPr(7)]), readPushedBranches: async (repo, base) => { asked.push([repo, base]); return [branch] } })
    const work = await source.work!(REPO)
    expect(work.pushedBranches).toEqual([branch])
    expect(work.prs.map((p) => p.number)).toEqual([7])
    expect(asked).toEqual([[REPO, 'develop']])
  })

  it('returns the PRs with no pushed branches, and warns, when the branch read fails', async () => {
    const warnings: string[] = []
    const source = createGhBackfillSource({ readGraph: async () => fetchResult([]), readWork: async () => workHeld([openPr(7)]), readPushedBranches: async () => { throw new Error('HTTP 502') }, warn: (line) => warnings.push(line) })
    const work = await source.work!(REPO)
    expect(work.pushedBranches).toBeUndefined()
    expect(work.prs.map((p) => p.number)).toEqual([7])
    expect(warnings).toEqual([`pushed branches for ${REPO} left unread: HTTP 502`])
  })
})

