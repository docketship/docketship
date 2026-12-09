// #2632: the hub reads GitHub by cursor. A webhook gap reads that one repo with `since=<last updated_at>` and touches only the changed issues; a whole-repo read is for a fresh install or an
// explicit repair. No test spawns `gh`: the runner, the token broker and the issue reads are fakes.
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

const held = (number: number, updatedAt: string): MirrorIssue => ({ number, title: `Issue ${number}`, state: 'open', stateReason: null, body: '', url: `https://github.com/${REPO}/issues/${number}`, updatedAt, labels: [], comments: [] })
const graphIssue = (number: number, updatedAt: string): GraphIssue => ({
  number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: '', url: `https://github.com/${REPO}/issues/${number}`, updatedAt, createdAt: '2026-11-01T00:00:00Z', labels: [], labelColors: {},
  parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [],
})

const opened = (number: number, updatedAt: string) => ({
  type: 'delivery', id: `d-${number}`, repo: REPO, event: 'issues',
  state: { action: 'opened', issue: { number, title: 'New', state: 'open', html_url: `https://github.com/${REPO}/issues/${number}`, updated_at: updatedAt } },
})

/** A hub over a mirror that already holds issues 7 (08:00) and 8 (09:00), so a read of it is a cursor read. */
async function setup(options: { seeded?: boolean } = {}) {
  const store = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store })
  if (options.seeded !== false) {
    await mirror.saveIssues(REPO, [held(7, '2026-11-04T08:00:00Z'), held(8, '2026-11-04T09:00:00Z')], [7, 8], [])
    await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  }
  const runs: string[] = []
  const wholeReads: string[] = []
  const issueReads: number[] = []
  /** What GitHub lists as updated since the cursor: the newest held issue again (inclusive `since`), and issue 9. */
  const listed = [{ number: 8, updated_at: '2026-11-04T09:00:00Z' }, { number: 9, updated_at: '2026-11-04T10:00:00Z' }]
  const gh: Pick<GitHubPort, 'run'> = {
    async run(args) {
      runs.push(args.join(' '))
      const path = args.at(-1) ?? ''
      return { stdout: path.includes('/issues?since=') ? `HTTP/2.0 200 OK\r\netag: "e1"\r\n\r\n${JSON.stringify(listed)}` : '{}', stderr: '' }
    },
  }
  const github = createHubGithub({
    store, gh, broker, repos: [REPO], now: () => 1_000_000, cooldownMs: 0,
    readGraph: async (repo): Promise<FetchResult> => {
      wholeReads.push(repo)
      return { graph: { repo, defaultBranch: 'develop', issues: [graphIssue(7, '2026-11-04T08:00:00Z'), graphIssue(8, '2026-11-04T09:00:00Z')] }, cost: { total: 1, requests: 1, remaining: 4999 } }
    },
    readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
    readIssue: async (_repo, number): Promise<IssueRead> => {
      issueReads.push(number)
      return { kind: 'issue', issue: graphIssue(number, '2026-11-04T10:00:00Z') }
    },
  })
  return { github, mirror, runs, wholeReads, issueReads }
}

const sinceRuns = (runs: string[]): string[] => runs.filter((run) => run.includes('/issues?since='))

describe('hub backfill by cursor (#2632)', () => {
  it('a webhook gap reads that one repo with since=<last updated_at> and reads only the changed issue', async () => {
    const h = await setup()
    // The delivery opens issue 3 at 11:00; the cursor is the newest issue held before it (8, at 09:00), not the delivery's own.
    expect(await h.github.applyDelivery(opened(3, '2026-11-04T11:00:00Z'))).toEqual({ applied: true, backfilled: true })
    expect(h.wholeReads).toEqual([])
    expect(sinceRuns(h.runs)).toHaveLength(1)
    expect(sinceRuns(h.runs)[0]).toContain(`repos/${REPO}/issues?since=2026-11-04T09%3A00%3A00Z&state=all`)
    // Issue 8 is listed again at the time the mirror holds, so only issue 9 is read.
    expect(h.issueReads).toEqual([9])
    expect((await h.mirror.loadIssues(REPO)).map((issue) => issue.number)).toEqual([3, 7, 8, 9])
  })

  it('reads the whole repo for a fresh install (an empty mirror), not by cursor', async () => {
    const h = await setup({ seeded: false })
    expect(await h.github.refreshRepo(REPO)).toEqual({ issues: true, prs: true })
    expect(h.wholeReads).toEqual([REPO])
    expect(sinceRuns(h.runs)).toEqual([])
  })

  it('reads a filled mirror by cursor, and the whole repo only under an explicit whole repair', async () => {
    const h = await setup()
    await h.github.refreshRepo(REPO)
    expect(h.wholeReads).toEqual([])
    expect(sinceRuns(h.runs)[0]).toContain('since=2026-11-04T09%3A00%3A00Z')
    expect(h.issueReads).toEqual([9])

    await h.github.refreshRepo(REPO, { whole: true })
    expect(h.wholeReads).toEqual([REPO])
  })
})
