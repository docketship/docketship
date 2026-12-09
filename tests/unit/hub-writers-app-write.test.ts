// docketship#5381: the hub's epic-id sync, the merge lane's issue close and the status-comment write post as the App. Each test runs one writer against a fake `gh`
// and a fake token lookup (`tokenWriteGh`, the hub's in-process broker writer) and asserts the write carries `GH_TOKEN` set to the App installation token.
import { describe, expect, it } from 'vitest'
import { createEpicIdSync } from '../../src/github-writes/epic-id-sync.js'
import { tokenWriteGh } from '../../src/github-app/app-write-gh.js'
import { createMerger } from '../../src/github-writes/merge-pr.js'
import { setCancelledStoryReady, setStoryStatusAsync } from '../../src/producer/picker/issue-marker-write.js'
import type { GhRunOptions } from '../../src/ports/index.js'
import type { Graph, GraphIssue } from '../../src/producer/issue-graph/schema.js'
import { FakeIssuesGithub } from '../helpers/fake-issues-gh.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { blockerReadAnswer } from '../helpers/merge-blockers-gh.js'
import { isMergeChecksRead, mergeChecksResponse } from '../helpers/merge-checks-gh.js'

const REPO = 'acme/widgets'
const APP_TOKEN = 'ghs_app_installation'

interface Call {
  args: string[]
  /** The `GH_TOKEN` the call's child environment carried; null means the child inherits the stored login. */
  token: string | null
  repo: string | undefined
}

/** A `gh` that records each call with the token it ran under, answering through `answer`. */
function recorder(answer: (args: readonly string[], opts?: GhRunOptions) => Promise<{ stdout: string; stderr: string }>) {
  const calls: Call[] = []
  return {
    calls,
    gh: {
      run: async (args: readonly string[], opts?: GhRunOptions) => {
        calls.push({ args: [...args], token: opts?.env?.GH_TOKEN ?? null, repo: opts?.repo })
        return answer(args, opts)
      },
    },
  }
}

const isPatch = (call: Call): boolean => call.args.includes('PATCH')

describe('the epic-id sync writes as the App', () => {
  const issue = (number: number, over: Partial<GraphIssue>): GraphIssue => ({
    number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: '', url: `https://github.com/${REPO}/issues/${number}`,
    updatedAt: '2026-11-02T12:00:00Z', labels: [], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [], ...over,
  })

  async function sync(tokenFor: (repo: string) => Promise<string | null>): Promise<Call[]> {
    const epic = issue(1132, { title: 'EPIC: a reusable GitHub mirror component', body: '## Done when\n\n- `test:` it works\n', labels: ['epic'] })
    const graph: Graph = { repo: REPO, defaultBranch: 'main', issues: [epic] }
    const { gh, calls } = recorder(async (args) => ({ stdout: args.includes('PATCH') ? '' : JSON.stringify({ body: epic.body, state: 'open' }), stderr: '' }))
    await createEpicIdSync({ graphs: () => [graph], writable: () => true, gh, writeGh: tokenWriteGh(gh, tokenFor, {}), warn: () => undefined }).reconcile()
    return calls
  }

  it('patches the epic body with the broker token for the epic\'s repo, and reads on the login', async () => {
    const asked: string[] = []
    const calls = await sync(async (repo) => (asked.push(repo), APP_TOKEN))
    expect(calls.filter(isPatch).map((c) => c.token)).toEqual([APP_TOKEN])
    expect(calls.filter((c) => !isPatch(c)).map((c) => c.token)).toEqual([null])
    expect(asked).toEqual([REPO])
  })

  it('patches on the login for a repo the App does not cover', async () => {
    expect((await sync(async () => null)).filter(isPatch).map((c) => c.token)).toEqual([null])
  })
})

describe('the merge lane closes a story issue as the App', () => {
  const HEAD = 'headsha1'
  const view = { state: 'MERGED', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', closingIssuesReferences: [{ number: 30, url: `https://github.com/${REPO}/issues/30` }] }

  async function land(tokenFor: (repo: string) => Promise<string | null>): Promise<Call[]> {
    const { gh, calls } = recorder(async (args) => {
      const reply = (stdout: string) => ({ stdout, stderr: '' })
      if (args[0] === 'pr' && args[1] === 'view') return reply(JSON.stringify(view))
      if (isMergeChecksRead([...args])) return reply(mergeChecksResponse(HEAD, [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }]))
      const blockerRead = blockerReadAnswer([...args])
      if (blockerRead !== undefined) return reply(blockerRead)
      if (args[0] === 'repo' && args[1] === 'view') return reply(JSON.stringify({ defaultBranchRef: { name: 'main' } }))
      if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/30` && !args.includes('PATCH')) return reply(JSON.stringify({ labels: [{ name: 'story' }] }))
      return reply('')
    })
    const merger = createMerger({ gh: fakeGitHub({ run: (args, opts) => gh.run(args, opts).then((r) => r.stdout) }), writeGh: tokenWriteGh(gh, tokenFor, {}), reviewed: { get: () => undefined, has: () => false, mark: () => undefined } })
    await merger.landMerged({ repo: REPO, number: 91 })
    return calls
  }

  it('closes the story with the broker token for the issue\'s repo', async () => {
    const asked: string[] = []
    const closes = (await land(async (repo) => (asked.push(repo), APP_TOKEN))).filter(isPatch)
    expect(closes.map((c) => c.args.slice(0, 2))).toEqual([['api', `repos/${REPO}/issues/30`]])
    expect(closes.map((c) => c.token)).toEqual([APP_TOKEN])
    expect(asked).toEqual([REPO])
  })

  it('closes on the login for a repo the App does not cover', async () => {
    expect((await land(async () => null)).filter(isPatch).map((c) => c.token)).toEqual([null])
  })
})

describe('the status-comment write posts as the App', () => {
  /** A story with a status comment already on it, so the next status is an update (a comment PATCH). */
  async function update(tokenFor: (repo: string) => Promise<string | null>, step: (gh: ReturnType<typeof tokenWriteGh>) => Promise<unknown>): Promise<Call[]> {
    const github = new FakeIssuesGithub()
    github.add({ repo: REPO, number: 7, state: 'open', stateReason: null, body: 'Story body.\n\n## Done when\n\n- test: it works.\n' })
    await setStoryStatusAsync(REPO, 7, { status: 'active', reason: 'building' }, github.gh)
    const { gh, calls } = recorder((args, opts) => github.gh.run(args, opts))
    await step(tokenWriteGh(gh, tokenFor, {}))
    return calls
  }

  it('setStoryStatusAsync edits the status comment with the broker token', async () => {
    const calls = await update(async () => APP_TOKEN, (gh) => setStoryStatusAsync(REPO, 7, { status: 'ready', reason: 'back to ready' }, gh))
    const writes = calls.filter(isPatch)
    expect(writes).toHaveLength(1)
    expect(writes[0]?.args.some((a) => /^repos\/.+\/issues\/comments\/\d+$/.test(a))).toBe(true)
    expect(writes.map((c) => c.token)).toEqual([APP_TOKEN])
  })

  it('setStoryStatusAsync writes on the login for a repo the App does not cover', async () => {
    const calls = await update(async () => null, (gh) => setStoryStatusAsync(REPO, 7, { status: 'ready', reason: 'back to ready' }, gh))
    expect(calls.filter(isPatch).map((c) => c.token)).toEqual([null])
  })

  it('setCancelledStoryReady edits the status comment with the broker token', async () => {
    const calls = await update(async () => APP_TOKEN, (gh) => setCancelledStoryReady(REPO, 7, 'the owner', gh))
    const writes = calls.filter(isPatch)
    expect(writes).toHaveLength(1)
    expect(writes.map((c) => c.token)).toEqual([APP_TOKEN])
  })
})
