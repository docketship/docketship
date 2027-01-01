// #2046: the hub runs the GitHub mirror and serves it under `repos`. No test spawns `gh` or reaches the network:
// the GitHub port and the token broker are fakes, and the relay frame is a stored one.
import { readFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { generateOpenApiDocument } from '../../../packages/hub/scripts/gen-openapi.ts'
import { createHubApp } from '../../../packages/hub/src/app.ts'
import { createAgentLink, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createHubGithub, GH_SIGNED_OUT, NO_INSTALLATION, TOKEN_MINT_FAILED, type HubGithub, type HubGithubOptions } from '../../../packages/hub/src/github.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue } from '../../../src/github-mirror/types.js'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import type { GhRunOptions, GitHubPort } from '../../../src/ports/types.js'
import type { FetchResult } from '../../../src/producer/issue-graph/fetch.js'
import type { GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import type { OpenPr, RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'
import { PUSHED_BRANCHES_QUERY } from '../../../src/producer/pr-graph/query.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const INSTALLATION_TOKEN = 'ghs_installation_token'
const auth = { Authorization: `Bearer ${TOKEN}` }

const issuesFrame: unknown = JSON.parse(readFileSync(new URL('../../fixtures/hub/relay-issues-frame.json', import.meta.url), 'utf8'))

interface Recording {
  nodes: Array<{ number: number; title: string; url: string; isDraft: boolean; baseRefName: string; headRefName: string; headRefOid: string; createdAt: string; commits: { nodes: Array<{ commit: { statusCheckRollup: { state: string } | null } }> } }>
}
const recorded: { repository: { pullRequests: Recording } } = JSON.parse(readFileSync(new URL('../../fixtures/recordings/large-repo-pr-page.json', import.meta.url), 'utf8'))
const CHECKS: Record<string, OpenPr['checks']> = { SUCCESS: 'success', FAILURE: 'failure', PENDING: 'pending' }

/** The first synthetic PRs (1008 failing, 1133 passing, 1000 passing), re-homed to acme/app. */
const RECORDED_PRS: OpenPr[] = recorded.repository.pullRequests.nodes.filter((node) => [1008, 1133, 1000].includes(node.number)).map((node) => ({
  number: node.number,
  title: node.title,
  url: `https://github.com/${REPO}/pull/${node.number}`,
  isDraft: node.isDraft,
  mergeable: 'MERGEABLE',
  baseRef: node.baseRefName,
  headRef: node.headRefName,
  headSha: node.headRefOid,
  labels: ['review'],
  closingIssues: [],
  checks: CHECKS[node.commits.nodes[0]?.commit.statusCheckRollup?.state ?? ''] ?? 'none',
  createdAt: node.createdAt,
  body: '',
  reviewDecision: null,
  files: [],
  filesTruncated: false,
}))

const graphIssue = (number: number, title: string, labels: string[] = []): GraphIssue => ({
  number,
  title,
  state: 'OPEN',
  stateReason: null,
  body: `body ${number}`,
  url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-04T12:00:00Z',
  createdAt: '2026-11-01T00:00:00Z',
  labels,
  labelColors: {},
  parent: null,
  // A graph read carries GitHub's open-blocker summary, so the record holds a count and the backfill does not read it again (#4829).
  blockedBy: { total: 0, nodes: [], unlisted: 0 },
  comments: [],
  prs: [],
})

interface GhRun {
  args: readonly string[]
  repo: string | undefined
  token: string | undefined
}

/** A GitHub port that records each run with the token its environment carried; it never touches a `gh` login. */
const fakeGh = () => {
  const runs: GhRun[] = []
  const gh: Pick<GitHubPort, 'run'> = {
    async run(args: readonly string[], opts?: GhRunOptions) {
      runs.push({ args, repo: opts?.repo, token: opts?.env?.GH_TOKEN })
      // #2632: a filled mirror is read by cursor, through the REST list of issues updated since; GitHub answers it with a status line and a body.
      // docketship#425: the work read also reads the repo's branches in one more GraphQL call; the fake answers it with a page of none.
      if (args.some((arg) => arg.includes('refs(refPrefix'))) return { stdout: '{"data":{"repository":{"refs":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}', stderr: '' }
      return { stdout: (args.at(-1) ?? '').includes('/issues?since=') ? 'HTTP/2.0 200 OK\r\n\r\n[]' : '{}', stderr: '' }
    },
  }
  return { gh, runs }
}

const fakeBroker = (token: string | null) => {
  const asked: string[] = []
  const scopedAsked: string[] = []
  let scopedMinted = 0
  const held = new Map<string, number>()
  const broker: TokenBroker = {
    kind: 'app',
    async tokenFor(repo) {
      asked.push(repo)
      return token
    },
    cachedTokenFor: () => null,
    /** Mints once per repo, like the real broker's cache; the expiry is an hour after the fake clock's start. */
    async scopedTokenFor(repo) {
      scopedAsked.push(repo)
      if (!token?.trim()) return null
      const cached = held.has(repo)
      if (!cached) {
        scopedMinted += 1
        held.set(repo, 1_000_000 + 3_600_000)
      }
      return { token, expiresAt: held.get(repo) ?? 0, cached }
    },
  }
  return { broker, asked, scopedAsked, scopedMints: () => scopedMinted }
}

const servers: Server[] = []

const startHub = async (github: HubGithub): Promise<string> => {
  const { server, base } = await listenHub(createHubApp({ token: TOKEN, version: '1', github }))
  servers.push(server)
  return base
}

/** A hub whose GitHub reads go through the fakes; `readGraph` and `readWork` stand in for the picker reads. */
const readyHub = async (token: string | null = INSTALLATION_TOKEN, extra: Partial<HubGithubOptions> = {}) => {
  const { gh, runs } = fakeGh()
  const { broker, asked, scopedAsked, scopedMints } = fakeBroker(token)
  const store = createMemoryStateStore()
  const clock = { at: 1_000_000 }
  const github = createHubGithub({
    store,
    gh,
    broker,
    repos: [REPO],
    now: () => clock.at,
    cooldownMs: 60_000,
    ...extra,
    readGraph: async (repo, port): Promise<FetchResult> => {
      await port.run(['api', 'graphql', '-f', 'query=issues'], { repo })
      return { graph: { repo, defaultBranch: 'develop', issues: [graphIssue(7, 'Hub serves the GitHub mirror', ['story']), graphIssue(8, 'Another issue', ['bug'])] }, cost: { total: 1, requests: 1, remaining: 4999 } }
    },
    readWork: async (repo, port): Promise<RepoWorkHeld> => {
      await port.run(['api', 'graphql', '-f', 'query=prs'], { repo })
      return { work: { repo, defaultBranch: 'develop', prs: RECORDED_PRS, branches: [] }, pullsEtag: null, checkEtags: {} }
    },
  })
  return { base: await startHub(github), github, store, runs, asked, scopedAsked, scopedMints, clock }
}

/** A hub whose gh port records each run's environment; `baseEnv` carries login tokens that must not reach the child. */
const envHub = async () => {
  const runs: GhRun[] = []
  const envs: NodeJS.ProcessEnv[] = []
  const gh: Pick<GitHubPort, 'run'> = {
    async run(args, opts) {
      runs.push({ args, repo: opts?.repo, token: opts?.env?.GH_TOKEN })
      envs.push(opts?.env ?? {})
      return { stdout: '{}', stderr: '' }
    },
  }
  const { broker } = fakeBroker(INSTALLATION_TOKEN)
  const github = createHubGithub({
    store: createMemoryStateStore(),
    gh,
    broker,
    repos: [REPO],
    baseEnv: { PATH: '/usr/bin', GH_TOKEN: 'login-gh', GITHUB_TOKEN: 'login-github', GH_ENTERPRISE_TOKEN: 'e1', GITHUB_ENTERPRISE_TOKEN: 'e2' },
    readGraph: async (repo, port): Promise<FetchResult> => {
      await port.run(['api'], { repo, env: { GITHUB_TOKEN: 'from-opts' } })
      return { graph: { repo, defaultBranch: 'develop', issues: [graphIssue(8, 'Another issue')] }, cost: { total: 1, requests: 1, remaining: 4999 } }
    },
    readWork: async (repo, port): Promise<RepoWorkHeld> => {
      await port.run(['api'], { repo })
      return { work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }
    },
  })
  return { base: await startHub(github), runs, envs }
}

afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const get = (base: string, path: string, init: RequestInit = { headers: auth }): Promise<Response> => fetch(`${base}${path}`, init)

const seedIssue = async (store: ReturnType<typeof createMemoryStateStore>, issue: MirrorIssue): Promise<void> => {
  await createStateStoreMirrorStore({ store }).saveIssues(REPO, [issue], [issue.number], [])
}

const heldIssue: MirrorIssue = {
  number: 7,
  title: 'Hub serves the GitHub mirror',
  state: 'open',
  stateReason: null,
  body: 'The hub reads the mirror.',
  url: `https://github.com/${REPO}/issues/7`,
  updatedAt: '2026-11-04T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }],
  comments: [],
}

describe('hub GitHub mirror (#2046)', () => {
  it('calls onMirrorChange after the delivery\'s entry is in the change log, so a feed pass the call starts reads it (#2631)', async () => {
    const seen: number[] = []
    const holder: { github?: HubGithub } = {}
    const { github, store } = await readyHub(INSTALLATION_TOKEN, {
      onMirrorChange: () => void holder.github?.mirror.readAfter(null).then((entries) => seen.push(entries.length)),
    })
    holder.github = github
    await seedIssue(store, heldIssue)
    await github.applyDelivery(issuesFrame)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(seen).toEqual([1])
  })

  it('shows an issue changed by a recorded relay issues frame in GET /api/repos/{owner}/{name}/issues/{number}', async () => {
    const { base, github, store, runs } = await readyHub()
    await seedIssue(store, heldIssue)
    expect(((await (await get(base, '/api/repos/acme/app/issues/7')).json()) as { title: string }).title).toBe('Hub serves the GitHub mirror')

    const result = await github.applyDelivery(issuesFrame)

    expect(result).toEqual({ applied: true, backfilled: false })
    const res = await get(base, '/api/repos/acme/app/issues/7')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { title: string; updatedAt: string; assignees: string[]; ext?: unknown }
    expect(body.title).toBe('Hub serves the GitHub mirror (renamed)')
    expect(body.updatedAt).toBe('2026-11-05T09:30:00Z')
    expect(body.assignees).toEqual(['octo'])
    expect(body.ext).toBeUndefined()
    // #2983: the payload lists no blockers, so the hub reads the delivered issue alone (one GraphQL issue read, here a read the fake port cannot parse); nothing else is read.
    expect(runs).toHaveLength(1)
    expect(runs[0]?.args.slice(0, 2)).toEqual(['api', 'graphql'])
    expect(runs[0]?.args.join(' ')).toContain('blockedBy(first:50)')
  })

  it('ignores a ready frame and a frame without a state patch', async () => {
    const { github } = await readyHub()
    expect(await github.applyDelivery({ type: 'ready', repos: [REPO] })).toEqual({ applied: false, backfilled: false })
    expect(await github.applyDelivery(JSON.stringify({ type: 'delivery', id: 'd-9', repo: REPO, event: 'push' }))).toEqual({ applied: false, backfilled: false })
    await expect(github.applyDelivery({ nonsense: true })).resolves.toEqual({ applied: false, backfilled: false })
  })

  // docketship#4552: a finished check run cannot prove the PR's other runs passed (docketship/docketship#4537 held `success` for 13 minutes while `test-app` ran), so the mirror keeps the held checks and the
  // hub reads that one PR. The read does not wait on the repo's 60 s read cooldown: the last event of a run can land seconds after the one before it, and a dropped read would leave a green PR `pending`.
  it('reads the one PR a finished, non-failing check run names, inside the repo read cooldown, and serves that read\'s verdict (#4552)', async () => {
    const reads: number[] = []
    const prAt = (checks: OpenPr['checks']): OpenPr => ({ ...(RECORDED_PRS[0] as OpenPr), number: 5, headSha: 'f'.repeat(40), checks })
    const verdicts: OpenPr['checks'][] = ['pending', 'success']
    const { base, github, runs } = await readyHub(INSTALLATION_TOKEN, {
      readPr: async (repo, _held, number, port) => {
        reads.push(number)
        await port.run(['api', 'graphql', '-f', 'query=one-pr'], { repo })
        return { work: { repo, defaultBranch: 'develop', prs: [prAt(verdicts[Math.min(reads.length - 1, 1)] ?? 'pending')], branches: [] }, pullsEtag: null, checkEtags: {} }
      },
    })
    const opened = { type: 'delivery', id: 'd-open', repo: REPO, event: 'pull_request', state: { action: 'opened', pull_request: { number: 5, title: 'PR 5', state: 'open', draft: false, merged: false, head: { sha: 'f'.repeat(40), ref: 'story/x' }, base: { ref: 'develop' }, updated_at: '2026-11-27T11:55:00Z', labels: [] } } }
    const finished = (id: string) => ({ type: 'delivery', id, repo: REPO, event: 'check_run', state: { action: 'completed', check_run: { head_sha: 'f'.repeat(40), status: 'completed', conclusion: 'success', pull_requests: [{ number: 5 }] } } })
    const checksOf = async () => ((await (await get(base, '/api/repos/acme/app/pulls/5')).json()) as { checks: string }).checks
    expect(await github.applyDelivery(opened)).toEqual({ applied: true, backfilled: false })
    expect(runs).toEqual([])

    // `Validate PR title` finishes green while `test-app` runs: the read says pending.
    expect(await github.applyDelivery(finished('d-title'))).toEqual({ applied: true, backfilled: true })
    expect(reads).toEqual([5])
    expect(await checksOf()).toBe('pending')

    // `gate` finishes seconds later, inside the cooldown: the PR is read again and the read says success.
    expect(await github.applyDelivery(finished('d-gate'))).toEqual({ applied: true, backfilled: true })
    expect(reads).toEqual([5, 5])
    expect(await checksOf()).toBe('success')

    // The two reads were of the one PR: no repo-wide read ran.
    expect(runs.every((run) => run.args.join(' ').includes('one-pr'))).toBe(true)

    // A run that finishes green on a PR already held `success` needs no read.
    expect(await github.applyDelivery(finished('d-tag'))).toEqual({ applied: true, backfilled: false })
    expect(reads).toEqual([5, 5])
  })

  it('fills the mirror through the fake GitHub port and serves the recorded checks of a PR on the pull resource', async () => {
    const { base, runs } = await readyHub()

    const res = await get(base, '/api/repos/acme/app/pulls/1008')

    expect(res.status).toBe(200)
    const failing = RECORDED_PRS.find((pr) => pr.number === 1008)
    expect(await res.json()).toMatchObject({ number: 1008, headSha: failing?.headSha, checks: 'failure' })
    expect(((await (await get(base, '/api/repos/acme/app/pulls/1133')).json()) as { checks: string }).checks).toBe('success')
    const list = (await (await get(base, '/api/repos/acme/app/pulls?$sort[number]=1')).json()) as { total: number; data: Array<{ number: number; ext?: unknown }> }
    expect(list.total).toBe(3)
    expect(list.data.map((pr) => pr.number)).toEqual([1000, 1008, 1133])
    expect(list.data[0]?.ext).toBeUndefined()
    // One backfill read both lists, the repo's override file (#2082) and its feature map directory (#4794); the later requests came from the mirror.
    expect(runs.map((run) => run.args[3] ?? run.args[2])).toEqual(['query=issues', 'query=prs', `query=${PUSHED_BRANCHES_QUERY}`, 'Accept: application/vnd.github.raw+json', 'repos/acme/app/contents/verify/features'])
  })

  it('asks the token broker for the installation token and never runs gh on the login', async () => {
    const { base, runs, asked } = await readyHub()

    const res = await get(base, '/api/repos/acme/app/issues/8')

    expect(res.status).toBe(200)
    expect(((await res.json()) as { title: string }).title).toBe('Another issue')
    expect(asked.length).toBeGreaterThan(0)
    expect(new Set(asked)).toEqual(new Set([REPO]))
    expect(runs.length).toBe(5)
    for (const run of runs) {
      expect(run.repo).toBe(REPO)
      expect(run.token).toBe(INSTALLATION_TOKEN)
    }
  })

  // docketship#5156: a repo the App is not installed on reads through the gh login instead of answering 503.
  it('reads through the gh login, with no installation token, when the broker has no token for the repo', async () => {
    const { base, runs, asked } = await readyHub(null)

    const res = await get(base, '/api/repos/acme/app/issues/8')

    expect(res.status).toBe(200)
    expect(new Set(asked)).toEqual(new Set([REPO]))
    expect(runs.length).toBe(5)
    for (const run of runs) expect(run.token).toBeUndefined()
  })

  it('answers 404 for an issue neither the mirror nor the backfill holds, and 503 for a gap when no GitHub reader is configured', async () => {
    const { base } = await readyHub()
    expect((await get(base, '/api/repos/acme/app/issues/999')).status).toBe(404)
    const bare = await startHub(createHubGithub({ store: createMemoryStateStore(), repos: [REPO] }))
    expect((await get(bare, '/api/repos/acme/app/issues/1')).status).toBe(503)
  })

  it('lists issues with the strict find query: state, label, $limit, $skip, $sort', async () => {
    const { base, github, store } = await readyHub()
    await seedIssue(store, heldIssue)
    await github.applyDelivery({ type: 'delivery', id: 'd-closed', repo: REPO, event: 'issues', state: { action: 'edited', issue: { number: 7, title: 'Closed now', state: 'closed', html_url: heldIssue.url, updated_at: '2026-11-05T10:00:00Z', labels: [{ name: 'story' }] } } })

    const all = (await (await get(base, '/api/repos/acme/app/issues')).json()) as { total: number; limit: number; skip: number; data: Array<{ number: number; state: string }> }
    expect(all).toMatchObject({ total: 1, limit: 10, skip: 0 })
    expect(all.data[0]).toMatchObject({ number: 7, state: 'closed' })
    expect(((await (await get(base, '/api/repos/acme/app/issues?state=open')).json()) as { total: number }).total).toBe(0)
    expect(((await (await get(base, '/api/repos/acme/app/issues?state=closed&label=story&$limit=1&$skip=0&$sort[updatedAt]=-1')).json()) as { total: number; limit: number }).limit).toBe(1)
    expect(((await (await get(base, '/api/repos/acme/app/issues?label=nope')).json()) as { total: number }).total).toBe(0)

    for (const bad of ['?bogus=1', '?state=weird', '?$sort[comments]=1', '?$limit=-1']) {
      const res = await get(base, `/api/repos/acme/app/issues${bad}`)
      expect(res.status, bad).toBe(400)
      expect(((await res.json()) as { name: string }).name).toBe('BadRequest')
    }
  })

  it('rejects a call without the bearer token', async () => {
    const { base } = await readyHub()
    expect((await get(base, '/api/repos/acme/app/issues', {})).status).toBe(401)
    expect((await get(base, '/api/repos/acme/app/pulls/1', {})).status).toBe(401)
  })

  it('runs one backfill for ten gap reads of one missing number, and another only after the cooldown', async () => {
    const { base, runs, clock } = await readyHub()
    for (let i = 0; i < 10; i += 1) expect((await get(base, '/api/repos/acme/app/issues/999')).status).toBe(404)
    expect(runs.length).toBe(5)
    expect((await get(base, '/api/repos/acme/app/issues/998')).status).toBe(404)
    expect((await get(base, '/api/repos/acme/app/pulls/997')).status).toBe(404)
    expect(runs.length).toBe(5)
    clock.at += 60_001
    expect((await get(base, '/api/repos/acme/app/issues/999')).status).toBe(404)
    expect(runs.length).toBe(10)
  })

  it('rejects an owner or name that is not a plain GitHub name, and lowercases the repo for the mirror and the broker', async () => {
    const { base, asked, runs, store } = await readyHub()
    for (const path of ['/api/repos/a%2Fb/app/issues/1', '/api/repos/acme/a%2Fb/issues', '/api/repos/acme/a%5Cb/issues', '/api/repos/ac$me/app/issues', '/api/repos/ac%20me/app/issues']) {
      const res = await get(base, path)
      expect(res.status, path).toBe(400)
      expect(((await res.json()) as { name: string }).name).toBe('BadRequest')
    }
    expect(asked).toEqual([])
    expect(runs).toEqual([])
    await seedIssue(store, heldIssue)
    expect((await get(base, '/api/repos/ACME/App/issues/7')).status).toBe(200)
    expect((await get(base, '/api/repos/ACME/APP/issues/8')).status).toBe(200)
    expect(new Set(asked)).toEqual(new Set([REPO]))
    expect(runs.every((run) => run.repo === REPO)).toBe(true)
  })

  it('treats an empty or whitespace token like no token', async () => {
    for (const token of ['', '   ', '\n\t']) {
      const { base, runs } = await readyHub(token)
      const res = await get(base, '/api/repos/acme/app/issues/8')
      expect(res.status, JSON.stringify(token)).toBe(200)
      expect(runs.map((run) => run.token)).toEqual([undefined, undefined, undefined, undefined, undefined])
    }
  })

  it('does not name the repo in a 503', async () => {
    const bare = await startHub(createHubGithub({ store: createMemoryStateStore(), repos: [REPO] }))
    const res = await get(bare, '/api/repos/acme/app/issues/8')
    expect(res.status).toBe(503)
    expect(((await res.json()) as { message: string }).message).not.toContain('acme')
  })

  it('serves only listed repos: another repo is 404 and a frame for it never backfills', async () => {
    const { base, github, runs, asked } = await readyHub()
    for (const path of ['/api/repos/other/repo/issues', '/api/repos/other/repo/issues/1', '/api/repos/other/repo/pulls/1']) {
      expect((await get(base, path)).status, path).toBe(404)
    }
    const opened = (repo: string, id: string) => ({ type: 'delivery', id, repo, event: 'issues', state: { action: 'opened', issue: { number: 3, title: 'New', state: 'open', html_url: `https://github.com/${repo}/issues/3`, updated_at: '2026-11-05T11:00:00Z' } } })
    expect(await github.applyDelivery(opened('other/repo', 'd-other'))).toEqual({ applied: false, backfilled: false })
    expect(await github.applyDelivery(opened('../x', 'd-bad'))).toEqual({ applied: false, backfilled: false })
    expect(runs).toEqual([])
    expect(asked).toEqual([])
    expect(await github.applyDelivery(opened('ACME/App', 'd-1'))).toEqual({ applied: true, backfilled: true })
    expect(runs.length).toBe(5)
    expect(await github.applyDelivery(opened('acme/app', 'd-2'))).toEqual({ applied: true, backfilled: false })
    expect(runs.length).toBe(5)
  })

  it('refuses a user token broker at creation', () => {
    const { gh } = fakeGh()
    const broker: TokenBroker = { kind: 'user', tokenFor: async () => 'x', cachedTokenFor: () => null }
    expect(() => createHubGithub({ store: createMemoryStateStore(), gh, broker, repos: [REPO] })).toThrow(/app/)
  })

  it('accepts $in, $nin and $ne on state and label, and nothing else beyond Feathers syntax', async () => {
    const { base, store } = await readyHub()
    await seedIssue(store, heldIssue)
    const total = async (query: string): Promise<number> => ((await (await get(base, `/api/repos/acme/app/issues?${query}`)).json()) as { total: number }).total
    expect(await total('state[$in][]=open&state[$in][]=closed')).toBe(1)
    expect(await total('state[$in][]=closed')).toBe(0)
    expect(await total('state[$ne]=closed')).toBe(1)
    expect(await total('label[$in][]=story&label[$in][]=bug')).toBe(1)
    expect(await total('label[$nin][]=story')).toBe(0)
    expect(await total('label[$ne]=bug')).toBe(1)
    expect((await get(base, '/api/repos/acme/app/issues?state[$gt]=a')).status).toBe(400)
    expect((await get(base, '/api/repos/acme/app/pulls?state[$bogus]=a')).status).toBe(400)
  })

  it('never lets a login token in baseEnv reach the gh child except the broker token', async () => {
    const { base, runs, envs } = await envHub()
    expect((await get(base, '/api/repos/acme/app/issues/8')).status).toBe(200)
    expect(runs.length).toBe(5)
    for (const env of envs) {
      expect(env.GH_TOKEN).toBe(INSTALLATION_TOKEN)
      expect(env.GITHUB_TOKEN).toBeUndefined()
      expect(env.GH_ENTERPRISE_TOKEN).toBeUndefined()
      expect(env.GITHUB_ENTERPRISE_TOKEN).toBeUndefined()
      expect(env.PATH).toBe('/usr/bin')
    }
  })

  it('#2069: every backfill gh run carries maxBuffer >= 64 MB and a >1 MB reply fills the mirror', async () => {
    const buffers: Array<number | undefined> = []
    const big = JSON.stringify({ pad: 'x'.repeat(1_200_000) })
    const gh: Pick<GitHubPort, 'run'> = {
      async run(_args, opts) {
        buffers.push(opts?.maxBuffer)
        return { stdout: big, stderr: '' }
      },
    }
    const { broker } = fakeBroker(INSTALLATION_TOKEN)
    const github = createHubGithub({
      store: createMemoryStateStore(),
      gh,
      broker,
      repos: [REPO],
      readGraph: async (repo, port): Promise<FetchResult> => {
        const { stdout } = await port.run(['api', 'graphql'], { repo })
        expect(stdout.length).toBeGreaterThan(1_000_000)
        return { graph: { repo, defaultBranch: 'develop', issues: [graphIssue(8, 'Big repo issue')] }, cost: { total: 1, requests: 1, remaining: 4999 } }
      },
      readWork: async (repo, port): Promise<RepoWorkHeld> => {
        await port.run(['api', 'graphql'], { repo })
        return { work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }
      },
    })
    const base = await startHub(github)
    expect((await get(base, '/api/repos/acme/app/issues/8')).status).toBe(200)
    expect(buffers.length).toBeGreaterThan(0)
    for (const buffer of buffers) expect(buffer).toBeGreaterThanOrEqual(64 * 1024 * 1024)
  })

  it('writes ext.issues and ext.branches on the meta, which mirror sync does not (#2082)', async () => {
    const { github, store } = await readyHub()
    await github.refreshRepo(REPO)
    const meta = await store.get('gh:acme/app:mirror-meta')
    expect(meta).toMatchObject({ ext: { issues: true, branches: [] } })
  })

  it('starts with no repo files and logs when the store cannot be read (#2082)', async () => {
    const logs: string[] = []
    const store = createMemoryStateStore()
    const broken = { ...store, getRecords: async () => { throw new Error('redis down') } }
    const github = createHubGithub({ store: broken, repos: [REPO], log: (line) => logs.push(line) })
    await expect(github.loadRepoFiles()).resolves.toBeUndefined()
    expect(github.repoFile(REPO)).toBeNull()
    expect(logs.join('\n')).toContain('redis down')
  })

  it('answers a malformed mirror row with a Feathers GeneralError, not a ZodError', async () => {
    const { base, store } = await readyHub()
    await store.putRecords('gh:acme/app:issues', { '5': { number: 5, title: 'no url', state: 'open', labels: [], comments: [] } })
    const res = await get(base, '/api/repos/acme/app/issues/5')
    expect(res.status).toBe(500)
    const body = (await res.json()) as { name: string; message: string }
    expect(body.name).toBe('GeneralError')
    expect(body.message).not.toMatch(/zod|expected/i)
  })

  it('hands the scoped token of an allowlisted repo from POST /api/repos/{owner}/{name}:token, 404 for another repo, 503 for a blank token', async () => {
    const post = (base: string, path: string): Promise<Response> => fetch(`${base}${path}`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' })
    const { base, scopedAsked } = await readyHub()
    const ok = await post(base, '/api/repos/acme/app:token')
    expect(ok.status).toBe(200)
    const body = (await ok.json()) as { token: string; expiresAt: string }
    expect(body.token).toBe(INSTALLATION_TOKEN)
    expect(body.expiresAt).toBe(new Date(1_000_000 + 3_600_000).toISOString())
    expect(scopedAsked).toEqual(['acme/app'])

    expect((await post(base, '/api/repos/other/repo:token')).status).toBe(404)
    expect(scopedAsked).toEqual(['acme/app'])

    const blank = await readyHub('  ')
    expect((await post(blank.base, '/api/repos/acme/app:token')).status).toBe(503)
  })

  // #4396: a thread writes on the stored login only for a repo with no App, so a failed mint answers in other words.
  it('answers 503 for a failed mint without saying the repo has no installation', async () => {
    const { gh } = fakeGh()
    const broker: TokenBroker = { ...fakeBroker(INSTALLATION_TOKEN).broker, scopedTokenFor: async () => Promise.reject(new Error('POST /app/installations/1/access_tokens returned 500: acme/app boom')) }
    const { base } = await readyHub(INSTALLATION_TOKEN, { gh, broker })
    const res = await fetch(`${base}/api/repos/acme/app:token`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(503)
    const text = await res.text()
    expect(text).toContain(TOKEN_MINT_FAILED)
    expect(text).not.toContain(NO_INSTALLATION)
    expect(text).not.toContain('acme/app')
  })

  // #5156: a hub with no App answers :token in the words the gh-app-write hook names, so a thread falls back to DOCKETSHIP_GH_NO_APP=1.
  it('answers 503 naming no installation when the hub has no App broker', async () => {
    const { gh } = fakeGh()
    const { base } = await readyHub(INSTALLATION_TOKEN, { gh, broker: undefined })
    const res = await fetch(`${base}/api/repos/acme/app:token`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(503)
    expect(await res.text()).toContain(NO_INSTALLATION)
  })

  it('serves a burst of :token calls from the broker cache and logs one line per call without the token', async () => {
    const post = (base: string): Promise<Response> => fetch(`${base}/api/repos/acme/app:token`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' })
    const logs: string[] = []
    const { base, scopedMints } = await readyHub(INSTALLATION_TOKEN, { log: (line) => logs.push(line) })
    for (let i = 0; i < 3; i += 1) expect((await post(base)).status).toBe(200)
    expect(scopedMints()).toBe(1)
    const lines = logs.filter((line) => line.includes('token'))
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('acme/app')
    expect(lines[0]).toContain('minted')
    expect(lines[1]).toContain('cached')
    expect(lines[0]).toContain(new Date(1_000_000 + 3_600_000).toISOString())
    for (const line of lines) expect(line).not.toContain(INSTALLATION_TOKEN)
  })

  it('answers GET /api/repos/{owner}/{name} with a Feathers 404 or 405 error', async () => {
    const { base } = await readyHub()
    const res = await get(base, '/api/repos/acme/app')
    expect([404, 405]).toContain(res.status)
    expect(((await res.json()) as { name: string }).name).toMatch(/NotFound|MethodNotAllowed/)
  })

  it('lists the new operations in openapi under the tag repos', () => {
    const spec = JSON.parse(JSON.stringify(generateOpenApiDocument())) as { tags: Array<{ name: string }>; paths: Record<string, Record<string, { tags: string[]; operationId: string }>> }
    const repos = Object.entries(spec.paths).filter(([path]) => path.startsWith('/api/repos/'))
    expect(repos.map(([path, item]) => `${Object.keys(item).join(',').toUpperCase()} ${path}`).sort()).toEqual([
      'GET /api/repos/autostart',
      'GET /api/repos/projects',
      'GET /api/repos/{owner}/{name}/issues',
      'GET /api/repos/{owner}/{name}/issues/{number}',
      'GET /api/repos/{owner}/{name}/pulls',
      'GET /api/repos/{owner}/{name}/pulls/{number}',
      'GET /api/repos/{owner}/{name}/pulls/{number}/checks',
      'POST /api/repos/autostart:save',
      'POST /api/repos/{owner}/{name}:token',
    ])
    for (const [, item] of repos) expect((item.get ?? item.post)?.tags).toEqual(['repos'])
    expect(spec.tags.map((tag) => tag.name)).toContain('repos')
    expect(spec.tags.filter((tag) => tag.name === 'repos').length).toBe(1)
  })
})

// docketship#4559: a success status on a PR the mirror holds pending leaves it pending and reads that PR alone, not the repo.
describe('hub GitHub mirror, a success commit status on a pending PR (#4559)', () => {
  const statusFrame = (id: string, sha: string, state: string) => ({ type: 'delivery', id, repo: REPO, event: 'status', state: { sha, context: 'docketship/done-when', state, branches: [{ name: 'feature' }] } })

  it('reads the PR the status names once, and no other PR or the repo', async () => {
    const read: number[] = []
    const { base, github, runs } = await readyHub(INSTALLATION_TOKEN, {
      readPr: async (repo, held, number) => {
        read.push(number)
        return { ...held, work: { ...held.work, prs: RECORDED_PRS.filter((pr) => pr.number === number).map((pr) => ({ ...pr, checks: 'success' as const })) } }
      },
    })
    const target = RECORDED_PRS.find((pr) => pr.number === 1000)
    expect(target).toBeDefined()
    // The first read fills the mirror; a pending status then holds PR 1000 pending.
    expect(((await (await get(base, '/api/repos/acme/app/pulls/1000')).json()) as { checks: string }).checks).toBe('success')
    await github.applyDelivery(statusFrame('d-s1', target?.headSha ?? '', 'pending'))
    expect(((await (await get(base, '/api/repos/acme/app/pulls/1000')).json()) as { checks: string }).checks).toBe('pending')
    read.length = 0
    const gaps = runs.length

    const outcome = await github.applyDelivery(statusFrame('d-s2', target?.headSha ?? '', 'success'))

    expect(outcome).toEqual({ applied: true, backfilled: true })
    expect(read).toEqual([1000])
    expect(runs).toHaveLength(gaps)
    expect(((await (await get(base, '/api/repos/acme/app/pulls/1000')).json()) as { checks: string }).checks).toBe('success')
  })

  it('reads nothing for a failure status, which the reducer settles itself', async () => {
    const read: number[] = []
    const { base, github } = await readyHub(INSTALLATION_TOKEN, {
      readPr: async (repo, held, number) => {
        read.push(number)
        return held
      },
    })
    const target = RECORDED_PRS.find((pr) => pr.number === 1000)
    await get(base, '/api/repos/acme/app/pulls/1000')
    await github.applyDelivery(statusFrame('d-s3', target?.headSha ?? '', 'pending'))

    expect(await github.applyDelivery(statusFrame('d-s4', target?.headSha ?? '', 'failure'))).toEqual({ applied: true, backfilled: false })
    expect(read).toEqual([])
  })
})

// docketship#5156: a hub with no GitHub App, or an App installed on some repos only, reads through the gh login.
describe('hub GitHub reads through the gh login (#5156)', () => {
  const OTHER = 'acme/other'
  /** A gh port that records each run's repo, its GH_TOKEN and the args; `signedOut` makes a run with no installation token fail as gh does with no login. */
  const loginGh = (signedOut = false) => {
    const runs: GhRun[] = []
    const gh: Pick<GitHubPort, 'run'> = {
      async run(args, opts) {
        const token = opts?.env?.GH_TOKEN
        runs.push({ args, repo: opts?.repo, token })
        if (signedOut && token !== INSTALLATION_TOKEN) throw Object.assign(new Error(`Command failed: gh ${args.join(' ')}\nTo get started with GitHub CLI, please run:  gh auth login`), { stderr: 'To get started with GitHub CLI, please run:  gh auth login' })
        return { stdout: '{}', stderr: '' }
      },
    }
    return { gh, runs }
  }
  const reads = (extra: Partial<HubGithubOptions>): Pick<HubGithubOptions, 'readGraph' | 'readWork'> & Partial<HubGithubOptions> => ({
    readGraph: async (repo, port): Promise<FetchResult> => {
      await port.run(['api', 'graphql', '-f', 'query=issues'], { repo })
      return { graph: { repo, defaultBranch: 'develop', issues: [graphIssue(8, 'Another issue')] }, cost: { total: 1, requests: 1, remaining: 4999 } }
    },
    readWork: async (repo, port): Promise<RepoWorkHeld> => {
      await port.run(['api', 'graphql', '-f', 'query=prs'], { repo })
      return { work: { repo, defaultBranch: 'develop', prs: RECORDED_PRS, branches: [] }, pullsEtag: null, checkEtags: {} }
    },
    ...extra,
  })

  it('with no broker, a backfill reads issues and pull requests through the gh runner, and a gap read answers data instead of 503', async () => {
    const { gh, runs } = loginGh()
    const github = createHubGithub({ store: createMemoryStateStore(), gh, repos: [REPO], baseEnv: { PATH: '/usr/bin', GH_TOKEN: 'login-gh' }, ...reads({}) })
    const base = await startHub(github)

    const issue = await get(base, '/api/repos/acme/app/issues/8')
    expect(issue.status).toBe(200)
    expect(((await issue.json()) as { title: string }).title).toBe('Another issue')
    expect((await get(base, '/api/repos/acme/app/pulls/1008')).status).toBe(200)
    expect(runs.map((run) => run.args[3] ?? run.args[2]).slice(0, 2)).toEqual(['query=issues', 'query=prs'])
    // The login's own GH_TOKEN reaches gh untouched; no installation token is set.
    for (const run of runs) expect(run.token).toBe('login-gh')
    expect(github.readGh).toBeDefined()
  })

  it('with the App installed on one repo only, that repo reads on the installation token and the other on the gh login', async () => {
    const { gh, runs } = loginGh()
    const broker: TokenBroker = { kind: 'app', tokenFor: async (repo) => (repo.toLowerCase() === REPO ? INSTALLATION_TOKEN : null), cachedTokenFor: () => null }
    const github = createHubGithub({ store: createMemoryStateStore(), gh, broker, repos: [REPO, OTHER], ...reads({}) })

    await github.refreshRepo(REPO)
    await github.refreshRepo(OTHER)

    const installed = runs.filter((run) => run.repo === REPO)
    const other = runs.filter((run) => run.repo === OTHER)
    expect(installed.length).toBeGreaterThan(0)
    expect(other.length).toBeGreaterThan(0)
    expect(installed.every((run) => run.token === INSTALLATION_TOKEN)).toBe(true)
    expect(other.every((run) => run.token === undefined)).toBe(true)
  })

  it('with the App installed, the gh runner sees no read on the login', async () => {
    const { gh, runs } = loginGh()
    const { broker } = fakeBroker(INSTALLATION_TOKEN)
    const github = createHubGithub({ store: createMemoryStateStore(), gh, broker, repos: [REPO], baseEnv: { GH_TOKEN: 'login-gh' }, ...reads({}) })
    await github.refreshRepo(REPO)
    expect(runs.length).toBeGreaterThan(0)
    expect(runs.filter((run) => run.token !== INSTALLATION_TOKEN)).toEqual([])
  })

  it('names gh auth login when the gh login is signed out, and the gap read answers 503', async () => {
    const { gh } = loginGh(true)
    const github = createHubGithub({ store: createMemoryStateStore(), gh, repos: [REPO], ...reads({}) })
    const base = await startHub(github)
    const res = await get(base, '/api/repos/acme/app/issues/8')
    expect(res.status).toBe(503)
    expect(((await res.json()) as { message: string }).message).toBe(GH_SIGNED_OUT)
    expect(GH_SIGNED_OUT).toContain('gh auth login')
  })
})

// docketship#431: a branch pushed with no PR becomes a row at the push. The relay's `push` frame names the ref; the hub reads that one branch (one GraphQL call) and the next rows read holds it, with no backfill between.
describe('hub GitHub mirror: a push delivery (#431)', () => {
  const NOW = new Date('2026-11-05T12:00:00.000Z')
  const SHA = 'd'.repeat(40)
  const branchNode = (name: string, over: Record<string, unknown> = {}) => ({ name, compare: { behindBy: 3 }, associatedPullRequests: { totalCount: 0 }, target: { oid: SHA, committedDate: '2026-11-05T11:00:00Z', author: { name: 'Reviewer One', user: { login: 'reviewer-one' } } }, ...over })
  const pushFrame = (ref: string, over: Record<string, unknown> = {}) => ({ type: 'delivery', id: `push-${ref}`, repo: REPO, event: 'push', state: { ref, after: SHA, created: true, deleted: false, ...over } })

  /** A hub that serves rows over a mirror held with one open PR (`story/7-open`); the fake gh answers a one-branch read from `branches`, and records every run. */
  const pushHub = async (branches: Record<string, unknown>) => {
    const runs: string[][] = []
    const gh: Pick<GitHubPort, 'run'> = {
      async run(args) {
        runs.push([...args])
        const asked = args.find((arg) => arg.startsWith('ref=refs/heads/'))
        if (asked !== undefined) return { stdout: JSON.stringify({ data: { repository: { ref: branches[asked.slice('ref=refs/heads/'.length)] ?? null } } }), stderr: '' }
        return { stdout: '{}', stderr: '' }
      },
    }
    const state = createMemoryStateStore()
    const mirror = createStateStoreMirrorStore({ store: state })
    await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    await mirror.savePrs(REPO, [{ number: 40, title: 'feat: open', state: 'open', draft: false, baseRef: 'develop', headRef: 'story/7-open', headSha: 'a'.repeat(40), updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'success' }], [40], [])
    const { broker } = fakeBroker(INSTALLATION_TOKEN)
    const github = createHubGithub({ store: state, gh, broker, repos: [REPO] })
    const threads = createMemoryThreadStore()
    await threads.replace('m1', { bootId: 'b1', lastSeq: 1, stale: false, threads: [] })
    const link = createAgentLink({ store: threads, timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
    const { server, base } = await listenHub(createHubApp({ token: TOKEN, version: '1', github, link, rows: { now: () => NOW } }))
    servers.push(server)
    return { github, base, runs }
  }
  const branchKeys = async (base: string): Promise<string[]> => ((await (await get(base, '/api/rows?kind=branch')).json()) as { data: Array<{ key: string }> }).data.map((row) => row.key)
  const branchReads = (runs: string[][]): string[][] => runs.filter((args) => args.some((arg) => arg.startsWith('ref=refs/heads/')))

  it('makes a pushed branch no PR names a branch row on the next rows read, from one read of that branch and no backfill', async () => {
    const { github, base, runs } = await pushHub({ 'study/six-folders': branchNode('study/six-folders') })
    expect(await branchKeys(base)).toEqual([])
    expect(await github.applyDelivery(pushFrame('refs/heads/study/six-folders'))).toEqual({ applied: true, backfilled: true })
    expect(await branchKeys(base)).toEqual([`branch:${REPO}@study/six-folders`])
    expect(branchReads(runs)).toHaveLength(1)
    expect(runs.filter((args) => args.join(' ').includes('refs(refPrefix'))).toEqual([])
  })

  it('adds no branch row for a push to a branch an open PR names, and none for a push to the default branch', async () => {
    const { github, base, runs } = await pushHub({ 'story/7-open': branchNode('story/7-open', { associatedPullRequests: { totalCount: 1 } }), develop: branchNode('develop', { compare: { behindBy: 0 } }) })
    await github.applyDelivery(pushFrame('refs/heads/story/7-open', { created: false }))
    await github.applyDelivery(pushFrame('refs/heads/develop', { created: false }))
    expect(await branchKeys(base)).toEqual([])
    // The default branch is never read; a push to it names no branch row.
    expect(branchReads(runs).every((args) => !args.includes('ref=refs/heads/develop'))).toBe(true)
  })

  it('drops the row of a branch whose deletion the push names', async () => {
    const { github, base } = await pushHub({ 'study/six-folders': branchNode('study/six-folders') })
    await github.applyDelivery(pushFrame('refs/heads/study/six-folders'))
    expect(await branchKeys(base)).toEqual([`branch:${REPO}@study/six-folders`])
    await github.applyDelivery(pushFrame('refs/heads/study/six-folders', { created: false, deleted: true }))
    expect(await branchKeys(base)).toEqual([])
  })

  it('leaves the row set unchanged for a tag push and for a push whose branch GitHub no longer lists', async () => {
    const { github, base } = await pushHub({})
    expect(await github.applyDelivery(pushFrame('refs/tags/v1.0.0'))).toEqual({ applied: false, backfilled: false })
    await github.applyDelivery(pushFrame('refs/heads/gone-already'))
    expect(await branchKeys(base)).toEqual([])
  })
})
