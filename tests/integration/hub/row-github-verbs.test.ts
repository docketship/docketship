// #2230: `POST /api/rows/{id}:<verb>` runs the page's GitHub writes on the hub: close, release, undefer, reopen, activate, approve (label step), accept-item, file-follow-up,
// merge, merge-now, mark-reviewed and close-pr. Writes run on the hub machine's `gh` login (no GH_TOKEN in the call); the reads the merger makes run on the App installation
// token of the repo the argv names. After a write the hub reads the repo back through the App token, so the next rows read shows the change. `reviewed` is a shared record set.
// No test reaches GitHub: one fake `gh` records every call with the token its environment carried, and the issue and PR reads are fakes over one `world`.
import { mkdtempSync } from 'node:fs'
import { setRepoAliases } from '../../../src/core/repo-alias.ts'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ThreadSchema } from '@docketship/contracts'
import { WebSocket } from 'ws'
import type { z } from 'zod'
import { afterAll, describe, expect, it } from 'vitest'
import { createPressStore, PRESS_SET } from '../../../packages/hub/src/carried-press-hub.ts'
import { createFlaggedCards } from '../../../packages/hub/src/flag-card.ts'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore, writableSets } from '../../../packages/hub/src/index.ts'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import type { GhRunOptions, GitHubPort } from '../../../src/ports/types.js'
import type { FetchResult } from '../../../src/producer/issue-graph/fetch.js'
import type { GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import { issueBodyArgs, issueCommentsArgs } from '../../../src/producer/picker/issue-marker-write.js'
import type { OpenPr, RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'
import { ReviewedStore } from '../../../src/state/reviewed-store.js'
import { createSharedReviewed } from '../../../src/state/shared-reviewed.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { LOG_FROM_START, type StateStore } from '../../../src/state/state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { FLAGGED_CARDS_EPIC } from '../../../src/github-writes/story-epics.js'
import { labelNamed } from '../../../src/core/docketship-labels.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const APP_TOKEN = 'ghs_app_installation_token'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const NOW = new Date('2026-11-05T12:00:00.000Z')
const NOW_ISO = '2026-11-05T12:00:00Z'
const iso = (text: string): string => new Date(text).toISOString()
const b64 = (text: string): string => Buffer.from(text).toString('base64url')
const sha = (char: string): string => char.repeat(40)

const VERBS = ['close', 'release', 'undefer', 'reopen', 'activate', 'approve', 'accept-item', 'file-follow-up', 'answer-input', 'flag', 'merge', 'merge-now', 'mark-reviewed', 'close-pr']

// ---- the world the fakes read: issues and open PRs, changed by the fake gh's writes ----

interface WorldIssue { title: string; /** The issue body; default: a Done-when and a Related section. */ body?: string; labels: string[]; state: 'OPEN' | 'CLOSED'; comments: Array<{ id: number; body: string }>; /** GitHub's `updatedAt`; a write moves it (the fake gh), default {@link SEEDED_AT}. */ updatedAt?: string }
interface WorldPr { title: string; headRef: string; headSha: string; checks: OpenPr['checks']; closes: number[]; labels: string[]; base?: string; /** The head is behind a base that requires up-to-date branches, so `gh pr merge` refuses it. */ behind?: boolean }
interface World { issues: Map<number, WorldIssue>; prs: Map<number, WorldPr>; /** The text of `.github/docketship.yml`, or null for none. */ repoFile: string | null; /** While set, the single-item reads the hub makes after a write throw. */ failReads: boolean; /** Issues the whole-repo list read answers with instead of the world's own copy: a lagging list. */ staleList: Map<number, WorldIssue>; /** Labels the repo lacks (docketship#136): a read of one answers 404 until a create adds it. */ absentLabels: Set<string> }

/** The `updatedAt` every seeded issue starts with, and the one a write by the fake gh moves it past. */
const SEEDED_AT = '2026-11-04T08:00:00Z'
const WRITTEN_AT = '2026-11-05T11:59:00Z'

const STATUS = (json: string): string => `<!-- docketship:status ${json} -->\nStory status. Docketship keeps this comment up to date.`
const ISSUE_URL = (n: number): string => `https://github.com/${REPO}/issues/${n}`

const seedWorld = (): World => ({
  issues: new Map<number, WorldIssue>([
    [7, { title: 'Ready story', labels: ['story', 'approved'], state: 'OPEN', comments: [] }],
    [10, { title: 'Held by label', labels: ['story', 'approved', 'on-hold'], state: 'OPEN', comments: [] }],
    [11, { title: 'Held by marker', labels: ['story', 'approved'], state: 'OPEN', comments: [{ id: 501, body: STATUS('{"status":"blocked","reason":"waiting on legal"}') }] }],
    [12, { title: 'Deferred story', labels: ['story', 'approved'], state: 'OPEN', comments: [{ id: 502, body: STATUS('{"status":"deferred","until":"2999-01-01"}') }] }],
    [13, { title: 'Closed story', labels: ['story', 'approved'], state: 'CLOSED', comments: [] }],
    [14, { title: 'Waits for a label', labels: ['story', 'approved'], state: 'OPEN', comments: [] }],
    [15, { title: 'Waits for a merge', labels: ['story', 'approved'], state: 'OPEN', comments: [] }],
    [17, { title: 'Waits for a label on its PR', labels: ['story', 'approved'], state: 'OPEN', comments: [] }],
    [18, { title: 'Waits for a label on one of two PRs', labels: ['story', 'approved'], state: 'OPEN', comments: [] }],
    [19, { title: 'Open epic', labels: ['epic'], state: 'OPEN', comments: [] }],
    // 16: open, a PR merged into develop, a done status and one James item unaccepted: the row reads closed-items and lists Accept item and File follow-up.
    [16, { title: 'Review items', labels: ['story', 'approved'], state: 'OPEN', comments: [{ id: 503, body: STATUS('{"status":"done"}') }] }],
    [22, { title: 'Waits for its own approval', labels: ['story', 'risk/security'], state: 'OPEN', comments: [] }],
    [20, { title: 'Proposed epic', labels: ['epic', 'proposed'], state: 'OPEN', comments: [] }],
  ]),
  prs: new Map<number, WorldPr>([
    // 31, 35, 36, 39: green, no hold under the low-risk policy, so each row reads `mergeable` (`auto` when the policy auto-merges). 32: no CI, so the row reads `review` until it is marked reviewed.
    // 38 closes the closed story 13, so its row offers Close PR. 39 targets epic/x, so a merge closes its issues itself.
    [31, { title: 'feat: thirty-one', headRef: 'story/31-x', headSha: sha('a'), checks: 'success', closes: [], labels: [] }],
    [32, { title: 'feat: thirty-two', headRef: 'story/32-x', headSha: sha('b'), checks: 'none', closes: [], labels: [] }],
    [33, { title: 'feat: thirty-three', headRef: 'story/33-x', headSha: sha('c'), checks: 'success', closes: [], labels: [] }],
    [35, { title: 'feat: thirty-five', headRef: 'story/35-x', headSha: sha('d'), checks: 'success', closes: [], labels: [] }],
    [36, { title: 'feat: thirty-six', headRef: 'story/15-x', headSha: sha('e'), checks: 'success', closes: [15], labels: [] }],
    [38, { title: 'feat: thirty-eight', headRef: 'story/13-x', headSha: sha('f'), checks: 'success', closes: [13], labels: [] }],
    [39, { title: 'feat: thirty-nine', headRef: 'story/39-x', headSha: sha('1'), checks: 'success', closes: [7, 10], labels: [], base: 'epic/x' }],
    // 40 closes story 17 alone; 41 and 42 both close story 18, so a label step that names no PR has no unambiguous closing PR.
    [40, { title: 'feat: forty', headRef: 'story/17-x', headSha: sha('2'), checks: 'success', closes: [17], labels: [] }],
    [41, { title: 'feat: forty-one', headRef: 'story/18-x', headSha: sha('3'), checks: 'success', closes: [18], labels: [] }],
    [42, { title: 'feat: forty-two', headRef: 'story/18-y', headSha: sha('4'), checks: 'success', closes: [18], labels: [] }],
  ]),
  repoFile: null,
  failReads: false,
  staleList: new Map<number, WorldIssue>(),
  absentLabels: new Set<string>(),
})

const graphIssueOf = (number: number, issue: WorldIssue): GraphIssue => ({
  number, title: issue.title, state: issue.state, stateReason: issue.state === 'CLOSED' ? 'COMPLETED' : null, body: issue.body ?? `## Done when\n${number === 16 ? 'Done when: `James:` the page shows the row' : `- [ ] it works (${number})`}\n\n## Related\nNone.\n`, url: ISSUE_URL(number),
  updatedAt: issue.updatedAt ?? SEEDED_AT, createdAt: '2026-11-01T08:00:00Z', labels: issue.labels, labelColors: {}, parent: issue.labels.includes('story') ? { number: 19, state: 'OPEN', labels: ['epic'] } : null, blockedBy: { total: 0, nodes: [] },
  comments: issue.comments.map((c) => c.body),
  prs: number === 15 ? [{ number: 36, state: 'OPEN', baseRefName: 'develop', body: 'Closes #15' }] : number === 17 ? [{ number: 40, state: 'OPEN', baseRefName: 'develop', body: 'Closes #17' }] : number === 18 ? [{ number: 41, state: 'OPEN', baseRefName: 'develop', body: 'Closes #18' }, { number: 42, state: 'OPEN', baseRefName: 'develop', body: 'Closes #18' }] : number === 16 ? [{ number: 50, state: 'MERGED', baseRefName: 'develop', body: '', mergedAt: '2026-11-04T10:00:00Z' }] : [],
})

const openPrOf = (number: number, pr: WorldPr): OpenPr => ({
  number, title: pr.title, url: `https://github.com/${REPO}/pull/${number}`, isDraft: false, mergeable: 'MERGEABLE', baseRef: pr.base ?? 'develop', headRef: pr.headRef, headSha: pr.headSha, labels: pr.labels,
  closingIssues: pr.closes, checks: pr.checks, createdAt: '2026-11-05T11:00:00Z', body: '', reviewDecision: null, files: [], filesTruncated: false,
})

// ---- the fake gh: records every call; answers the reads the write code makes; applies the writes to the world ----

interface GhCall { args: string[]; token: string | undefined; cwd: string | undefined; repo: string | undefined }

const prOfArgs = (args: readonly string[]): number => Number(args[2])

const fakeGh = (world: World, events: string[]) => {
  const calls: GhCall[] = []
  const answer = (args: readonly string[]): string => {
    const [a, b] = args
    if (a === 'pr' && b === 'view') {
      const pr = world.prs.get(prOfArgs(args))
      return JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: (pr?.labels ?? []).map((name) => ({ name })), headRefOid: pr?.headSha ?? sha('0'), baseRefName: pr?.base ?? 'develop', closingIssuesReferences: (pr?.closes ?? []).map((n) => ({ url: ISSUE_URL(n) })) })
    }
    if (a === 'api' && b === 'graphql') {
      const number = Number((args.find((arg) => arg.startsWith('number=')) ?? 'number=0').slice('number='.length))
      return JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [{ commit: { oid: world.prs.get(number)?.headSha ?? sha('0'), statusCheckRollup: { contexts: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }] } } } } })
    }
    if (a === 'api' && args.some((arg) => arg.endsWith('contents/.github/docketship.yml'))) {
      if (world.repoFile === null) throw Object.assign(new Error('HTTP 404'), { stdout: 'HTTP/2.0 404 Not Found\r\n\r\n' })
      return `HTTP/2.0 200 OK\r\nEtag: "v1"\r\n\r\n${world.repoFile}`
    }
    const labelRead = /^repos\/[^/]+\/[^/]+\/labels\/(.+)$/.exec(args.length === 2 ? (b ?? '') : '')
    if (a === 'api' && labelRead !== null) {
      if (world.absentLabels.has(decodeURIComponent(labelRead[1] ?? ''))) throw new Error('gh: Not Found (HTTP 404)')
      return '{}'
    }
    if (a === 'repo' && b === 'view') return JSON.stringify({ defaultBranchRef: { name: 'develop' } })
    const comments = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(args.find((arg) => arg.startsWith('repos/')) ?? '')
    if (a === 'api' && args.includes('--paginate') && comments?.[1] !== undefined) {
      return (world.issues.get(Number(comments[1]))?.comments ?? []).map((c) => JSON.stringify({ id: c.id, body: c.body, user: 'example-owner', userType: 'User', createdAt: '2026-11-01T08:00:00Z' })).join('\n')
    }
    if (a === 'api' && args.includes('.body')) return 'body\n'
    if (a === 'issue' && b === 'create') return `${ISSUE_URL(99)}\n`
    // #4312: the flag's epic search finds the open flagged-cards epic, so no epic is created.
    if (a === 'issue' && b === 'list') return JSON.stringify([{ number: 7, title: FLAGGED_CARDS_EPIC.title, state: 'OPEN' }])
    // docketship#4590: the filing reads the epic's sub-issue count and the new issue's database id.
    const read = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(args.length === 2 ? (b ?? '') : '')
    if (a === 'api' && read !== null) return JSON.stringify({ id: 5000000 + Number(read[1]) })
    return ''
  }
  const apply = (args: readonly string[]): void => {
    const [a, b] = args
    const issue = a === 'issue' ? world.issues.get(Number(args[2])) : undefined
    if (issue !== undefined && b === 'close') issue.state = 'CLOSED'
    if (issue !== undefined && b === 'reopen') issue.state = 'OPEN'
    if (a === 'pr' && (b === 'merge' || b === 'close')) world.prs.delete(Number(args[2]))
    // A comment posted with `gh api repos/<repo>/issues/<n>/comments -f body=...` joins the issue's comments, as GitHub would list it.
    const posted = a === 'api' && !args.includes('--paginate') ? /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(args[1] ?? '') : null
    const commented = posted === null ? undefined : world.issues.get(Number(posted[1]))
    const text = args.find((arg) => arg.startsWith('body='))
    if (commented !== undefined && text !== undefined) commented.comments.push({ id: 900 + commented.comments.length, body: text.slice('body='.length) })
    const patched = a === 'api' && args.includes('PATCH') && args.includes('state=closed') ? /issues\/(\d+)$/.exec(args[1] ?? '')?.[1] : undefined
    if (patched !== undefined) { const closed = world.issues.get(Number(patched)); if (closed !== undefined) closed.state = 'CLOSED' }
    if (a === 'api' && args.includes('POST') && /^repos\/[^/]+\/[^/]+\/labels$/.test(args[1] ?? '')) world.absentLabels.delete((args.find((arg) => arg.startsWith('name=')) ?? '').slice('name='.length))
    if (issue !== undefined && b === 'edit' && args.includes('--add-label')) issue.labels.push(args[args.indexOf('--add-label') + 1] as string)
    // A label removal on the issue: the label leaves it and GitHub moves its `updatedAt`.
    const unlabelled = a === 'api' && args.includes('DELETE') ? /issues\/(\d+)\/labels\/([^/]+)$/.exec(args[1] ?? '') : null
    const labelled = unlabelled === null ? undefined : world.issues.get(Number(unlabelled[1]))
    if (labelled !== undefined && unlabelled !== null) { labelled.labels = labelled.labels.filter((label) => label !== unlabelled[2]); labelled.updatedAt = WRITTEN_AT }
  }
  const gh: Pick<GitHubPort, 'run'> = {
    async run(args: readonly string[], opts?: GhRunOptions) {
      calls.push({ args: [...args], token: opts?.env?.GH_TOKEN, cwd: opts?.cwd, repo: opts?.repo })
      events.push(`gh ${args.slice(0, 3).join(' ')}`)
      if (args[0] === 'pr' && args[1] === 'merge' && world.prs.get(prOfArgs(args))?.behind === true) throw new Error(`Command failed: gh ${args.join(' ')}\nX Pull request ${REPO}#${args[2]} is not mergeable: the head branch is not up to date with the base branch.`)
      apply(args)
      return { stdout: answer(args), stderr: '' }
    },
  }
  return { gh, calls }
}

const broker: TokenBroker = { kind: 'app', tokenFor: async () => APP_TOKEN, cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: APP_TOKEN, expiresAt: Date.UTC(2030, 0, 1), cached: false }) }

// ---- threads: story 14 waits for the `risk/security` label, story 15 for a merge of PR 36 ----

type AgentThread = z.infer<typeof ThreadSchema>
const threadOf = (story: number, finalText: string): AgentThread => ({
  threadId: `dk.${b64(`story:${REPO}#${story}`)}.0001`, title: `Work story ${story}`, projectId: 'p1', createdAt: iso('2026-11-05T11:00:00Z'), updatedAt: iso('2026-11-05T11:55:00Z'), settledAt: null, archivedAt: null, deletedAt: null,
  branch: `story/${story}-x`, worktreePath: '/tmp/wt', parentThreadId: null,
  runs: [{ status: 'completed', ordinal: 1, requestedAt: iso('2026-11-05T11:00:30Z'), runId: 'run-1' }],
  messages: [
    { id: 'm2', role: 'assistant', createdAt: iso('2026-11-05T11:50:00Z'), text: finalText, streaming: false, createdBy: null },
    { id: 'm1', role: 'user', createdAt: iso('2026-11-05T11:00:10Z'), text: `Work story ${story}`, streaming: false, createdBy: null },
  ],
  openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null,
})
const LABEL_THREAD = threadOf(14, 'Built it.\nWAITING ON JAMES: apply the risk/security label')
const MERGE_THREAD = threadOf(15, 'PR is up.\nWAITING ON JAMES: merge PR #36')
const PR_LABEL_THREAD = threadOf(17, 'PR is up.\nWAITING ON JAMES: apply the risk/security label to PR #40')
// docketship#5481: the ask is a question, and it names no label; the Approve press adds `approved` to the story it names.
const APPROVE_STORY_THREAD = threadOf(22, 'Built it.\nWAITING ON JAMES: Approve story 22 so Claude can add the label?')
const AMBIGUOUS_LABEL_THREAD = threadOf(18, 'Two PRs are up.\nWAITING ON JAMES: apply the risk/security label to the PR')

// ---- the rig ----

const servers: Server[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

interface Sent { kind: string; threadId: string; text?: string }
interface Rig {
  base: string
  world: World
  calls: GhCall[]
  /** gh calls, `readGraph` and `readWork` in the order they ran. */
  events: string[]
  /** What the agent received. */
  inbox: Sent[]
  /** The bridges' shared store, as the hub's `reviewed` writer scopes it. */
  shared: StateStore
  /** What the hub logged. */
  logs: string[]
  /** Replaces the policy the rows derive from. The rig's `policyVersion` never moves, so the held rows stay as they were until a verb derives them afresh. */
  setPolicy(policy: Partial<typeof DEFAULT_REPO_POLICY>): void
  /** One forced whole-repo read (readGraph, readWork) written to the mirror, as the hub's own refresh pass does. */
  refresh(): Promise<unknown>
}
interface RigOptions {
  allowCommands?: boolean
  /** The repo policy auto-merges (a green PR reads `auto`, not `mergeable`). Default false. */
  autoMerge?: boolean
  roleGate?: { cachedRefusal(op: string): string | null; refusal?(op: string): Promise<string | null> }
  /** The hub has no App reader: the merger's reads fall back to the login. */
  noAppReader?: boolean
  /** Changes the seeded world before the first read. */
  seed?: (world: World) => void
}

const startHub = async (options: RigOptions = {}): Promise<Rig> => {
  const world = seedWorld()
  options.seed?.(world)
  const logs: string[] = []
  let policy: typeof DEFAULT_REPO_POLICY = { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: options.autoMerge === true }
  const events: string[] = []
  const { gh, calls } = fakeGh(world, events)
  const state = createMemoryStateStore()
  const shared = createMemoryStateStore()
  const github = createHubGithub({
    store: state, repos: [REPO], gh, broker, cooldownMs: 0,
    // The single-item reads a write is followed by. Each goes through the port the hub hands it, which carries the installation token.
    readIssue: async (repo, number, port) => {
      events.push(`readIssue ${number}`)
      await port.run(['api', `repos/${repo}/issues/${number}`], { repo })
      if (world.failReads) throw new Error('GitHub is unreachable')
      const found = world.issues.get(number)
      return found === undefined ? { kind: 'gone' } : { kind: 'issue', issue: graphIssueOf(number, found) }
    },
    readPr: async (repo, held, number, port) => {
      events.push(`readPr ${number}`)
      await port.run(['api', `repos/${repo}/pulls/${number}`], { repo })
      if (world.failReads) throw new Error('GitHub is unreachable')
      const found = world.prs.get(number)
      const others = held.work.prs.filter((pr) => pr.number !== number)
      return { ...held, work: { ...held.work, prs: found === undefined ? others : [...others, openPrOf(number, found)] } }
    },
    readGraph: async (repo, port): Promise<FetchResult> => {
      events.push('readGraph')
      // The read goes through the port the backfill hands it, which carries the installation token.
      await port.run(['api', `repos/${repo}/issues`, '--paginate'], { repo })
      return { graph: { repo, defaultBranch: 'develop', issues: [...world.issues].map(([n, i]) => graphIssueOf(n, world.staleList.get(n) ?? i)) }, cost: { total: 1, requests: 1, remaining: 4999 } }
    },
    readWork: async (repo): Promise<RepoWorkHeld> => {
      events.push('readWork')
      return { work: { repo, defaultBranch: 'develop', prs: [...world.prs].map(([n, p]) => openPrOf(n, p)), branches: [] }, pullsEtag: null, checkEtags: {} }
    },
  })
  await github.refreshRepo(REPO, { whole: true })
  const reviewed = createSharedReviewed({ store: writableSets(shared, ['reviewed'], ['ledger:changes']), now: () => NOW })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 2000, log: () => undefined, newId: (() => { let n = 0; return () => `req-${++n}` })() })
  const app = createHubApp({
    token: TOKEN, version: '1', github: options.noAppReader === true ? { ...github, readGh: undefined } : github, link, allowCommands: options.allowCommands ?? true, log: (message) => logs.push(message),
    rows: { now: () => NOW, viewer: () => ({ login: 'example-owner', role: 'maintainer' }), policy: () => ({ repos: { [REPO]: policy } }), policyVersion: () => 0, ...(options.roleGate === undefined ? {} : { roleGate: options.roleGate as never }) },
    githubWrites: { gh, reviewed, flagged: createFlaggedCards(writableSets(shared, ['flagged'])), presses: { store: createPressStore(writableSets(shared, [PRESS_SET])), now: () => NOW } }, buildId: 'abc1234',
  })
  const { server, port, base } = await listenHub(app)
  servers.push(server)
  const inbox: Sent[] = []
  const socket = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as Sent & { requestId?: string }
    inbox.push(message)
    if (typeof message.requestId === 'string') socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: {} }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'alpha', agentVersion: '0', t3EnvironmentId: 'env-1', bootId: 'b', lastSeq: 0 }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [LABEL_THREAD, MERGE_THREAD, PR_LABEL_THREAD, AMBIGUOUS_LABEL_THREAD, APPROVE_STORY_THREAD] }))
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const page = (await (await fetch(`${base}/api/threads`, { headers: auth })).json()) as { total: number }
    if (page.total === 5) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  // The seed read and the thread wait are not part of any verb's calls.
  calls.length = 0
  events.length = 0
  return { base, world, calls, events, inbox, shared, logs, refresh: () => github.refreshRepo(REPO, { whole: true }), setPolicy: (next) => { policy = { ...policy, ...next } } }
}

const keyOf = (kind: 'story' | 'pr' | 'epic', n: number): string => `${kind}:${REPO}#${n}`
const post = (rig: Rig, key: string, verb: string, body: unknown = {}): Promise<Response> => fetch(`${rig.base}/api/rows/${encodeURIComponent(key)}:${verb}`, { method: 'POST', headers: auth, body: JSON.stringify(body) })
const rowOf = async (rig: Rig, key: string): Promise<{ status: number; row: { key: string; state: { kind: string; facts: { kind: string } } } }> => {
  const res = await fetch(`${rig.base}/api/rows/${encodeURIComponent(key)}`, { headers: auth })
  return { status: res.status, row: (await res.json()) as never }
}
/** The calls that ran on the login: no installation token in the environment. */
const login = (rig: Rig): string[][] => rig.calls.filter((c) => c.token === undefined).map((c) => c.args)
const app = (rig: Rig): string[][] => rig.calls.filter((c) => c.token === APP_TOKEN).map((c) => c.args)

describe('the rig (these pass before the verbs exist, so a red verb test is the verb)', () => {
  it('derives the rows each verb acts on', async () => {
    const rig = await startHub()
    const facts = async (key: string): Promise<string> => (await rowOf(rig, key)).row.state.facts.kind
    expect(await facts(keyOf('story', 10))).toBe('held')
    expect(await facts(keyOf('story', 11))).toBe('held')
    expect(await facts(keyOf('story', 12))).toBe('deferred')
    expect(await facts(keyOf('story', 13))).toBe('closed')
    expect(await facts(keyOf('epic', 20))).toBe('needs-owner')
    expect(await facts(keyOf('pr', 31))).toBe('mergeable')
    expect(await facts(keyOf('pr', 32))).toBe('needs-review')
    expect(await facts(keyOf('story', 15))).toBe('in-review')
    expect(await facts(keyOf('story', 14))).toBe('ready')
  })
})

describe('#2230: the GitHub write verbs on rows/{id}', () => {
  it('close runs `gh issue close` on the login with --repo and no cwd, reason completed or not planned', async () => {
    const rig = await startHub()
    const done = await post(rig, keyOf('story', 7), 'close')
    expect(done.status).toBe(200)
    expect(((await done.json()) as { key: string }).key).toBe(keyOf('story', 7))
    expect(login(rig)).toEqual([['issue', 'close', '7', '--repo', REPO, '--reason', 'completed']])
    expect(rig.calls.every((c) => c.cwd === undefined)).toBe(true)
    const dropped = await startHub()
    await post(dropped, keyOf('story', 7), 'close', { as: 'dropped' })
    expect(login(dropped)).toEqual([['issue', 'close', '7', '--repo', REPO, '--reason', 'not planned']])
  })

  it('release removes the on-hold label of a label hold, and writes the active status of a marker hold', async () => {
    const byLabel = await startHub()
    expect((await post(byLabel, keyOf('story', 10), 'release')).status).toBe(200)
    expect(login(byLabel)).toEqual([['api', `repos/${REPO}/issues/10/labels/on-hold`, '-X', 'DELETE']])
    const byMarker = await startHub()
    expect((await post(byMarker, keyOf('story', 11), 'release')).status).toBe(200)
    const calls = login(byMarker)
    expect(calls.slice(0, 2)).toEqual([issueBodyArgs(REPO, 11), issueCommentsArgs(REPO, 11)])
    const written = calls.slice(2).flat().find((arg) => arg.startsWith('body='))
    expect(written).toContain('Story status: active')
    expect(written).toContain(`"confirmedAt":"${NOW_ISO}"`)
  })

  it('release on a row that is not held is a 409 and writes nothing', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('story', 7), 'release')).status).toBe(409)
    expect(rig.calls).toEqual([])
  })

  it('undefer writes the active status of a deferred story', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('story', 12), 'undefer')).status).toBe(200)
    const calls = login(rig)
    expect(calls.slice(0, 2)).toEqual([issueBodyArgs(REPO, 12), issueCommentsArgs(REPO, 12)])
    expect(calls.slice(2).flat().find((arg) => arg.startsWith('body='))).toContain('Story status: active')
  })

  it('reopen reopens the issue, then writes the active status; the answered row is the reopened story', async () => {
    const rig = await startHub()
    const done = await post(rig, keyOf('story', 13), 'reopen')
    expect(done.status).toBe(200)
    const calls = login(rig)
    expect(calls[0]).toEqual(['issue', 'reopen', '13', '--repo', REPO])
    expect(calls.slice(1, 3)).toEqual([issueBodyArgs(REPO, 13), issueCommentsArgs(REPO, 13)])
    expect(((await done.json()) as { state: { facts: { kind: string } } }).state.facts.kind).not.toBe('closed')
  })

  it('activate removes the proposed label, then writes the active status', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('epic', 20), 'activate')).status).toBe(200)
    const calls = login(rig)
    expect(calls[0]).toEqual(['issue', 'edit', '20', '--repo', REPO, '--remove-label', 'proposed'])
    expect(calls.slice(1, 3)).toEqual([issueBodyArgs(REPO, 20), issueCommentsArgs(REPO, 20)])
    expect(calls.slice(3).flat().find((arg) => arg.startsWith('body='))).toContain('Story status: active')
  })

  it('approve on a label step adds the label with `gh issue edit`, then sends the thread "James applied the label" through the agent link', async () => {
    const rig = await startHub()
    const done = await post(rig, keyOf('story', 14), 'approve')
    expect(done.status).toBe(200)
    expect(login(rig)).toEqual([['issue', 'edit', '14', '--repo', REPO, '--add-label', 'risk/security']])
    expect(rig.inbox.filter((m) => m.kind === 'message')).toEqual([expect.objectContaining({ threadId: LABEL_THREAD.threadId, text: 'James applied the risk/security label. Continue the story.' })])
  })

  it('approve on a thread\'s "Approve story N so Claude can add the label?" adds `approved` to that story and resumes the thread (docketship#5481)', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('story', 22), 'approve')).status).toBe(200)
    expect(login(rig)).toEqual([['api', `repos/${REPO}/labels/approved`], ['issue', 'edit', '22', '--repo', REPO, '--add-label', 'approved']])
    expect(rig.inbox.filter((m) => m.kind === 'message')).toEqual([expect.objectContaining({ threadId: APPROVE_STORY_THREAD.threadId, text: 'James applied the approved label. Continue the story.' })])
  })

  // docketship#136: a repo without the listed label gets it created, with the list's colour and description, before the add.
  it('approve creates the approved label first when the repo lacks it, then adds it', async () => {
    const rig = await startHub({ seed: (world) => world.absentLabels.add('approved') })
    expect((await post(rig, keyOf('story', 22), 'approve')).status).toBe(200)
    const entry = labelNamed('approved')!
    expect(login(rig)).toEqual([
      ['api', `repos/${REPO}/labels/approved`],
      ['api', `repos/${REPO}/labels`, '-X', 'POST', '-f', 'name=approved', '-f', `color=${entry.color}`, '-f', `description=${entry.description}`],
      ['issue', 'edit', '22', '--repo', REPO, '--add-label', 'approved'],
    ])
  })

  // docketship#2273: replaces the bridge test 'applies a PR label to the named closing PR, not its story' (tests/integration/row-action-route.test.ts).
  it('approve on a label step that names a closing PR adds the label to that PR with `gh pr edit`, not to the story', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('story', 17), 'approve')).status).toBe(200)
    expect(login(rig)).toEqual([['pr', 'edit', '40', '--repo', REPO, '--add-label', 'risk/security']])
    expect(rig.inbox.filter((m) => m.kind === 'message')).toEqual([expect.objectContaining({ threadId: PR_LABEL_THREAD.threadId, text: 'James applied the risk/security label. Continue the story.' })])
  })

  it('approve on a PR label step with two closing PRs and none named is a 409 and writes nothing', async () => {
    const rig = await startHub()
    const refused = await post(rig, keyOf('story', 18), 'approve')
    expect(refused.status).toBe(409)
    expect(((await refused.json()) as { message: string }).message).toContain('no unambiguous closing PR')
    expect(login(rig)).toEqual([])
    expect(rig.inbox.filter((m) => m.kind === 'message')).toEqual([])
  })

  it('approve on a row that has no label step is a 409 (a launch step belongs to #2231) and writes nothing', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('story', 7), 'approve')).status).toBe(409)
    expect(rig.calls).toEqual([])
    expect(rig.inbox.filter((m) => m.kind === 'message')).toEqual([])
  })

  it('accept-item posts the accepted-item comment on the issue', async () => {
    const rig = await startHub()
    const done = await post(rig, keyOf('story', 16), 'accept-item', { itemText: 'James: the page shows the row' })
    expect(done.status).toBe(200)
    const calls = login(rig)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.slice(0, 3)).toEqual(['api', `repos/${REPO}/issues/16/comments`, '-f'])
    expect(calls[0]?.[3]).toContain('James: the page shows the row')
  })

  it('file-follow-up creates the issue with --repo, the item text as title, the back-reference in the body and the epic as parent', async () => {
    const rig = await startHub()
    const done = await post(rig, keyOf('story', 16), 'file-follow-up', { itemText: 'James: the page shows the row', text: 'Also show the age.' })
    expect(done.status).toBe(200)
    // #4312: the follow-up files through `fileStory`: the create under the epic (19), then the Related patch.
    const creates = login(rig).filter((a) => a[0] === 'issue' && a[1] === 'create')
    expect(creates).toHaveLength(1)
    const [create] = creates as [string[]]
    expect(create.slice(0, 6)).toEqual(['issue', 'create', '--repo', REPO, '--title', 'James: the page shows the row'])
    expect(login(rig).map((a) => a.join(' '))).toContain(`api repos/${REPO}/issues/19/sub_issues -X POST -F sub_issue_id=5000099`)
    expect(create[create.indexOf('--body') + 1]).toContain('Filed as a review follow-up on #16')
    const patch = login(rig).find((a) => a[0] === 'api' && a.includes('PATCH') && a[1] === `repos/${REPO}/issues/99`)
    expect(patch?.find((a) => a.startsWith('body='))).toMatch(/\n## Related\n/)
  })

  it('merge reads the PR on the App token and merges on the login with --match-head-commit; the merged PR leaves the rows', async () => {
    const rig = await startHub()
    const done = await post(rig, keyOf('pr', 31), 'merge', { headSha: sha('a') })
    expect(done.status).toBe(200)
    expect(rig.calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'view')).toMatchObject({ token: APP_TOKEN, repo: REPO })
    expect(rig.calls.find((c) => c.args[0] === 'repo' && c.args[1] === 'view')).toMatchObject({ token: APP_TOKEN, repo: REPO })
    expect(rig.calls.filter((c) => c.args[0] === 'pr' && c.args[1] === 'merge')).toEqual([{ args: ['pr', 'merge', '31', '--repo', REPO, '--squash', '--match-head-commit', sha('a')], token: undefined, cwd: undefined, repo: undefined }])
    expect((await rowOf(rig, keyOf('pr', 31))).status).toBe(404)
  })

  it('merge-now merges an auto PR the same way', async () => {
    const rig = await startHub({ autoMerge: true })
    expect((await post(rig, keyOf('pr', 35), 'merge-now', { headSha: sha('d') })).status).toBe(200)
    expect(login(rig)).toContainEqual(['pr', 'merge', '35', '--repo', REPO, '--squash', '--match-head-commit', sha('d')])
  })

  it('merge with no head sha merges the head the row holds', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('pr', 31), 'merge')).status).toBe(200)
    expect(login(rig)).toContainEqual(['pr', 'merge', '31', '--repo', REPO, '--squash', '--match-head-commit', sha('a')])
  })

  it('merge with a head sha other than the PR head is a 409 and merges nothing', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('pr', 31), 'merge', { headSha: sha('f') })).status).toBe(409)
    expect(rig.calls.filter((c) => c.args[1] === 'merge')).toEqual([])
  })

  it('merge on a story row whose thread waits for the merge merges the closing PR, then sends the thread "James merged PR"', async () => {
    const rig = await startHub()
    const done = await post(rig, keyOf('story', 15), 'merge', { headSha: sha('e') })
    expect(done.status).toBe(200)
    expect(login(rig)).toContainEqual(['pr', 'merge', '36', '--repo', REPO, '--squash', '--match-head-commit', sha('e')])
    expect(rig.inbox.filter((m) => m.kind === 'message')).toEqual([expect.objectContaining({ threadId: MERGE_THREAD.threadId, text: 'James merged PR #36. Continue the story.' })])
  })

  // docketship#5139: the press is carried to the head GitHub's update makes; src/github-writes/carried-press.ts and tests/unit/merge-pr-actions.test.ts hold the rest.
  it('merge on a PR behind a strict base updates its branch on the login, saves the press and says so in x-merge-updating', async () => {
    const rig = await startHub({ seed: (world) => { world.prs.get(31)!.behind = true } })
    const done = await post(rig, keyOf('pr', 31), 'merge', { headSha: sha('a') })
    expect(done.status).toBe(200)
    expect(done.headers.get('x-merge-updating')).toBe('true')
    expect(login(rig)).toContainEqual(['api', '-X', 'PUT', `repos/${REPO}/pulls/31/update-branch`, '-f', `expected_head_sha=${sha('a')}`])
    expect(await rig.shared.getAllRecords('merge-pressed')).toMatchObject({ [keyOf('pr', 31)]: { head: sha('a'), updated: null, base: 'develop' } })
    expect((await rowOf(rig, keyOf('pr', 31))).status).toBe(200)
  })

  it('a merge that merges carries no x-merge-updating header', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('pr', 31), 'merge', { headSha: sha('a') })).headers.get('x-merge-updating')).toBeNull()
  })

  it('merge on a story row whose closing PR is behind tells the thread the PR has not merged', async () => {
    const rig = await startHub({ seed: (world) => { world.prs.get(36)!.behind = true } })
    const done = await post(rig, keyOf('story', 15), 'merge', { headSha: sha('e') })
    expect(done.status).toBe(200)
    expect(done.headers.get('x-merge-updating')).toBe('true')
    expect(rig.inbox.filter((m) => m.kind === 'message')).toEqual([expect.objectContaining({ threadId: MERGE_THREAD.threadId, text: 'James pressed Merge on PR #36. Its branch was behind the base, so docketship updated it and merges it when the checks pass. It has not merged yet; do not close the story until it does.' })])
  })

  it('close-pr closes an open PR whose closing stories are closed, with `gh pr close --repo`', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('pr', 38), 'close-pr')).status).toBe(200)
    expect(login(rig)).toEqual([['pr', 'close', '38', '--repo', REPO]])
    expect(app(rig).some((args) => args[0] === 'pr' && args[1] === 'view')).toBe(true)
  })

  it('mark-reviewed comments on the PR on the login', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('pr', 32), 'mark-reviewed')).status).toBe(200)
    expect(login(rig)).toEqual([['api', `repos/${REPO}/issues/32/comments`, '-f', `body=Marked reviewed by James in docketship at ${sha('b').slice(0, 7)}.`]])
  })

  it('a verb with a missing row is a 404 and one with a malformed id a 400, each with no gh call', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('story', 999), 'close')).status).toBe(404)
    expect((await post(rig, 'nonsense', 'close')).status).toBe(400)
    expect(rig.calls).toEqual([])
  })
})

const READS = (rig: Rig): string[] => rig.events.filter((e) => e.startsWith('readIssue') || e.startsWith('readPr') || e === 'readGraph' || e === 'readWork')

describe('#2230: the read-back updates the mirror', () => {
  it('a write is followed by a read of the affected issue alone, on the App token, and the next rows read shows it', async () => {
    const rig = await startHub()
    expect((await rowOf(rig, keyOf('story', 7))).row.state.facts.kind).not.toBe('closed')
    expect((await post(rig, keyOf('story', 7), 'close')).status).toBe(200)
    // One read of issue 7, after the write; no whole-repo read (readGraph, readWork) runs.
    expect(READS(rig)).toEqual(['readIssue 7'])
    expect(rig.events.indexOf('readIssue 7')).toBeGreaterThan(rig.events.indexOf('gh issue close 7'))
    // docketship#346: before the close, the verb lists the repo's open PRs on the App token, to refuse a close while one of them closes the story.
    expect(app(rig)).toEqual([['pr', 'list', '--repo', REPO, '--state', 'open', '--limit', '100', '--json', 'number,headRefName,body'], ['api', `repos/${REPO}/issues/7`]])
    expect((await rowOf(rig, keyOf('story', 7))).row.state.facts.kind).toBe('closed')
    const mirrored = (await (await fetch(`${rig.base}/api/repos/${REPO}/issues/7`, { headers: auth })).json()) as { state: string }
    expect(mirrored.state).toBe('closed')
  })

  it('a PR write is followed by a read of that PR alone, so a closed PR is gone from the next read', async () => {
    const rig = await startHub()
    expect((await rowOf(rig, keyOf('pr', 38))).status).toBe(200)
    expect((await post(rig, keyOf('pr', 38), 'close-pr')).status).toBe(200)
    expect(READS(rig)).toEqual(['readPr 38'])
    expect(rig.events.indexOf('readPr 38')).toBeGreaterThan(rig.events.indexOf('gh pr close 38'))
    expect((await rowOf(rig, keyOf('pr', 38))).status).toBe(404)
  })

  it('a merge reads the PR and each issue it closed once, after the last write', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('pr', 39), 'merge', { headSha: sha('1') })).status).toBe(200)
    expect(login(rig)).toContainEqual(['api', `repos/${REPO}/issues/7`, '-X', 'PATCH', '-f', 'state=closed', '-f', 'state_reason=completed'])
    expect(login(rig)).toContainEqual(['api', `repos/${REPO}/issues/10`, '-X', 'PATCH', '-f', 'state=closed', '-f', 'state_reason=completed'])
    expect([...READS(rig)].sort()).toEqual(['readIssue 10', 'readIssue 7', 'readPr 39'])
    const lastWrite = rig.events.map((e, i) => (e.startsWith('gh api repos/acme/app/issues/') && e.endsWith(' -X') ? i : -1)).reduce((a, b) => Math.max(a, b), -1)
    expect(rig.events.findIndex((e) => e.startsWith('readIssue') || e.startsWith('readPr'))).toBeGreaterThan(lastWrite)
  })

  it('a verb that fails writes nothing and reads nothing back', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('story', 7), 'release')).status).toBe(409)
    expect(rig.events).toEqual([])
  })

  it('a failed read-back is logged and answered 200 with the row as it stood and an x-mirror-read: failed header', async () => {
    const rig = await startHub()
    rig.world.failReads = true
    const done = await post(rig, keyOf('story', 7), 'close')
    expect(done.status).toBe(200)
    expect(done.headers.get('x-mirror-read')).toBe('failed')
    expect(((await done.json()) as { state: { facts: { kind: string } } }).state.facts.kind).not.toBe('closed')
    expect(rig.logs.filter((line) => /read-back/.test(line))).toHaveLength(1)
    expect(rig.logs.join('\n')).toContain('GitHub is unreachable')
    // The write happened; a later good read shows it.
    expect(login(rig)).toEqual([['issue', 'close', '7', '--repo', REPO, '--reason', 'completed']])
  })

  // #2473: a whole-repo list read that GitHub answers late still shows the label the release removed; its `updatedAt` is older than the read-back's.
  it('a stale whole-repo list that still shows the released label and an older updatedAt leaves the story released', async () => {
    const rig = await startHub()
    expect((await rowOf(rig, keyOf('story', 10))).row.state.facts.kind).toBe('held')
    expect((await post(rig, keyOf('story', 10), 'release')).status).toBe(200)
    expect((await rowOf(rig, keyOf('story', 10))).row.state.facts.kind).not.toBe('held')
    // The lagging list: the issue as it was before the release (label present, `updatedAt` seeded).
    rig.world.staleList.set(10, { title: 'Held by label', labels: ['story', 'approved', 'on-hold'], state: 'OPEN', comments: [] })
    rig.events.length = 0
    await rig.refresh()
    expect(rig.events).toContain('readGraph')
    expect((await rowOf(rig, keyOf('story', 10))).row.state.facts.kind).not.toBe('held')
    const mirrored = (await (await fetch(`${rig.base}/api/repos/${REPO}/issues/10`, { headers: auth })).json()) as { labels: string[] }
    expect(mirrored.labels).not.toContain('on-hold')
  })

  it('a whole-repo list read newer than the mirror replaces the issue, so a label added on GitHub shows', async () => {
    const rig = await startHub()
    rig.world.issues.get(7)?.labels.push('on-hold')
    rig.world.issues.get(7)!.updatedAt = '2026-11-05T11:58:00Z'
    await rig.refresh()
    expect((await rowOf(rig, keyOf('story', 7))).row.state.facts.kind).toBe('held')
  })

  it('a read-back whose updatedAt is older than the issue the mirror holds leaves the mirror copy in place', async () => {
    const rig = await startHub()
    // The mirror holds issue 7 as seeded (updatedAt 2026-11-04). The read that follows the close answers an older copy of the issue.
    rig.world.issues.get(7)!.updatedAt = '2026-11-03T08:00:00Z'
    expect((await post(rig, keyOf('story', 7), 'close')).status).toBe(200)
    expect(READS(rig)).toEqual(['readIssue 7'])
    expect((await rowOf(rig, keyOf('story', 7))).row.state.facts.kind).not.toBe('closed')
  })

  it('a good read-back sets no x-mirror-read header', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('story', 7), 'close')).headers.get('x-mirror-read')).toBeNull()
  })
})

describe('#2230: the role gate and admission match the bridge', () => {
  const refusingAll = { cachedRefusal: (): string | null => 'James only', refusal: async (): Promise<string | null> => 'James only' }

  it('every GitHub verb is a 403 when the role gate refuses its op, before any lookup or gh call', async () => {
    const rig = await startHub({ roleGate: refusingAll })
    for (const verb of VERBS) expect((await post(rig, keyOf('story', 7), verb, { itemText: 'x', input: 'Name', text: 'y', cardText: 'z' })).status, verb).toBe(403)
    expect(rig.calls).toEqual([])
    expect(rig.events).toEqual([])
    expect(rig.inbox.filter((m) => m.kind === 'message')).toEqual([])
  })

  it('the gate is asked for the verb being run, so a gate that refuses merge alone leaves close open', async () => {
    const rig = await startHub({ roleGate: { cachedRefusal: (op) => (op === 'merge' ? 'Merge needs a maintainer' : null), refusal: async (op) => (op === 'merge' ? 'Merge needs a maintainer' : null) } })
    const refused = await post(rig, keyOf('pr', 31), 'merge', { headSha: sha('a') })
    expect(refused.status).toBe(403)
    expect(((await refused.json()) as { message: string }).message).toContain('Merge needs a maintainer')
    expect((await post(rig, keyOf('story', 7), 'close')).status).toBe(200)
  })

  it('merge on an auto PR is a 409 (only merge-now is offered then) and merges nothing; merge-now merges it', async () => {
    const rig = await startHub({ autoMerge: true })
    expect((await rowOf(rig, keyOf('pr', 31))).row.state.facts.kind).toBe('auto')
    const refused = await post(rig, keyOf('pr', 31), 'merge', { headSha: sha('a') })
    expect(refused.status).toBe(409)
    expect(((await refused.json()) as { message: string }).message).toContain('merge is not available on this row')
    expect(rig.calls).toEqual([])
    expect((await post(rig, keyOf('pr', 31), 'merge-now', { headSha: sha('a') })).status).toBe(200)
    expect(login(rig)).toContainEqual(['pr', 'merge', '31', '--repo', REPO, '--squash', '--match-head-commit', sha('a')])
  })

  // #3191: a held PR's Merge press is the review, so a hold that appeared after the page rendered no longer stops the press; the head the page showed still pins the merge.
  it('a hold that appeared after the rows were last derived admits the merge as James\'s press at the head the page showed', async () => {
    const rig = await startHub()
    // The held rows read the PR as mergeable, and the policy change moves no version the rows watch.
    expect((await rowOf(rig, keyOf('pr', 31))).row.state.facts.kind).toBe('mergeable')
    rig.setPolicy({ risk: 'high' })
    expect((await rowOf(rig, keyOf('pr', 31))).row.state.facts.kind).toBe('mergeable')
    expect((await post(rig, keyOf('pr', 31), 'merge', { headSha: sha('a') })).status).toBe(200)
    expect(login(rig)).toContainEqual(['pr', 'merge', '31', '--repo', REPO, '--squash', '--match-head-commit', sha('a')])
  })

  // #3194: a card rendered "Ready to merge" (confirm `Merge this PR?`) names no hold, so a press that carries `mergeable` on a row that now reads needs-review is not the review of that hold.
  it('a merge that carries the mergeable state the page showed is a 409 naming the hold once the row reads needs-review, and merges nothing', async () => {
    const rig = await startHub()
    rig.setPolicy({ risk: 'high' })
    const refused = await post(rig, keyOf('pr', 31), 'merge', { headSha: sha('a'), shownState: 'mergeable' })
    expect(refused.status).toBe(409)
    const message = ((await refused.json()) as { message: string }).message
    expect(message).toBe('#31 is now held (risk high); the card showed mergeable, so reload and review the hold')
    expect(rig.calls.filter((c) => c.args[1] === 'merge')).toEqual([])
  })

  it('a merge that carries the needs-review state the page showed is admitted on a row that reads needs-review', async () => {
    const rig = await startHub()
    rig.setPolicy({ risk: 'high' })
    expect((await post(rig, keyOf('pr', 31), 'merge', { headSha: sha('a'), shownState: 'needs-review' })).status).toBe(200)
    expect(login(rig)).toContainEqual(['pr', 'merge', '31', '--repo', REPO, '--squash', '--match-head-commit', sha('a')])
  })

  it('a merge that carries mergeable is admitted while the row still reads mergeable, and a shownState that is not a row state is a 400', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('pr', 31), 'merge', { headSha: sha('a'), shownState: 'bogus' })).status).toBe(400)
    expect((await post(rig, keyOf('pr', 31), 'merge', { headSha: sha('a'), shownState: 'mergeable' })).status).toBe(200)
  })

  it('a verb the row does not list is a 409 whatever the verb: close-pr on an open PR with no closed story, accept-item on a ready story', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('pr', 31), 'close-pr')).status).toBe(409)
    expect((await post(rig, keyOf('story', 7), 'accept-item', { itemText: 'x' })).status).toBe(409)
    expect(rig.calls).toEqual([])
  })

  it('the rows list each verb the tests above run, so the admission is the bridge\'s own list', async () => {
    const rig = await startHub()
    const ops = async (key: string): Promise<string[]> => {
      const res = await fetch(`${rig.base}/api/rows/${encodeURIComponent(key)}`, { headers: auth })
      return ((await res.json()) as { presentation: { actions: Array<{ op: string; disabled?: string }> } }).presentation.actions.filter((a) => a.disabled === undefined).map((a) => a.op)
    }
    expect(await ops(keyOf('story', 7))).toContain('close')
    expect(await ops(keyOf('story', 10))).toContain('release')
    expect(await ops(keyOf('story', 12))).toContain('undefer')
    expect(await ops(keyOf('story', 13))).toContain('reopen')
    expect(await ops(keyOf('epic', 20))).toContain('activate')
    expect(await ops(keyOf('story', 14))).toContain('approve')
    expect(await ops(keyOf('story', 15))).toContain('merge')
    expect(await ops(keyOf('story', 16))).toEqual(expect.arrayContaining(['accept-item', 'file-follow-up']))
    expect(await ops(keyOf('pr', 31))).toContain('merge')
    expect(await ops(keyOf('pr', 32))).toContain('mark-reviewed')
    expect(await ops(keyOf('pr', 38))).toContain('close-pr')
  })
})

describe('#2230: the merge method and the App reader', () => {
  it('the merge method is read from the repo file afresh, not from the copy the hub holds', async () => {
    const rig = await startHub()
    // The hub's held copy has no file; the file now sets develop to rebase.
    rig.world.repoFile = 'merge_method:\n  develop: rebase\n'
    expect((await post(rig, keyOf('pr', 31), 'merge', { headSha: sha('a') })).status).toBe(200)
    expect(login(rig)).toContainEqual(['pr', 'merge', '31', '--repo', REPO, '--rebase', '--match-head-commit', sha('a')])
    expect(app(rig).some((args) => args.some((arg) => arg.endsWith('contents/.github/docketship.yml')))).toBe(true)
  })

  it('with no App reader the merger reads on the login, and the hub warns once that it does', async () => {
    const rig = await startHub({ noAppReader: true })
    expect((await post(rig, keyOf('pr', 31), 'merge', { headSha: sha('a') })).status).toBe(200)
    expect((await post(rig, keyOf('pr', 33), 'merge', { headSha: sha('c') })).status).toBe(200)
    expect(rig.calls.filter((c) => c.args[0] === 'pr' && c.args[1] === 'view').every((c) => c.token === undefined)).toBe(true)
    expect(rig.logs.filter((line) => /fall(s)? back to the .?gh.? login/.test(line))).toHaveLength(1)
  })
})

describe('#2230: reviewed is a shared record set', () => {
  it('mark-reviewed writes the PR head to the shared `reviewed` set and names it in the change log, and the row reads mergeable', async () => {
    const rig = await startHub()
    expect((await rowOf(rig, keyOf('pr', 32))).row.state.facts.kind).toBe('needs-review')
    expect((await post(rig, keyOf('pr', 32), 'mark-reviewed')).status).toBe(200)
    expect(await rig.shared.getRecords('reviewed', [keyOf('pr', 32)])).toEqual({ [keyOf('pr', 32)]: { headSha: sha('b'), at: NOW.toISOString() } })
    const log = await rig.shared.readAfter('ledger:changes', LOG_FROM_START)
    expect(log.map((item) => item.entry)).toContainEqual({ set: 'reviewed', id: keyOf('pr', 32) })
    expect((await rowOf(rig, keyOf('pr', 32))).row.state.facts.kind).toBe('mergeable')
  })

  // #3191: Merge is listed on a PR in review but disabled while the PR has no CI, and the verb refuses a disabled button.
  it('a PR in review with no CI is refused a merge with no gh call', async () => {
    const rig = await startHub()
    expect((await rowOf(rig, keyOf('pr', 32))).row.state.facts.kind).toBe('needs-review')
    expect((await post(rig, keyOf('pr', 32), 'merge', { headSha: sha('b') })).status).toBe(409)
    expect(rig.calls.filter((c) => c.args[1] === 'merge')).toEqual([])
  })

  it('a bridge reads what the hub wrote, and the hub reads what a bridge wrote', async () => {
    const rig = await startHub()
    await post(rig, keyOf('pr', 32), 'mark-reviewed')
    const dir = mkdtempSync(join(tmpdir(), 'reviewed-'))
    // The bridge's reader: its own `reviewed.json` merged with the shared set.
    const bridge = createSharedReviewed({ store: rig.shared, file: new ReviewedStore(join(dir, 'reviewed.json')), now: () => NOW })
    await bridge.load()
    expect(bridge.has(keyOf('pr', 32), sha('b'))).toBe(true)
    bridge.mark(keyOf('pr', 40), sha('9'))
    await bridge.flush()
    const hub = createSharedReviewed({ store: rig.shared, now: () => NOW })
    await hub.load()
    expect(hub.get(keyOf('pr', 40))).toBe(sha('9'))
  })
})

describe('#2230: the commands switch', () => {
  it('every GitHub verb is a 403 with no allowCommands, and none reaches gh or the agent', async () => {
    const rig = await startHub({ allowCommands: false })
    for (const verb of VERBS) {
      const res = await post(rig, keyOf('story', 7), verb, { itemText: 'x', input: 'Name', text: 'y', cardText: 'z', headSha: sha('a') })
      expect(res.status, verb).toBe(403)
    }
    expect(rig.calls).toEqual([])
    expect(rig.inbox.filter((m) => m.kind === 'message')).toEqual([])
  })

  it('the spec declares every verb, so an undeclared one stays a 405', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('story', 7), 'frobnicate')).status).toBe(405)
    const declared = await import('../../../packages/hub/src/schemas.ts')
    for (const verb of VERBS) expect(declared.declaredVerbs('rows'), verb).toContain(verb)
  })
})

describe('docketship#3860: the answer-input verb on an approve card with owner inputs', () => {
  const OWNER_BODY = '## Done when\n- [ ] it works\n\n## Related\n- none found: story related printed nothing\n\n## Owner inputs\n- Name: the product name shown on invoices\n- Apply the DNS change:\n  ```sh\n  pulumi up --stack prod\n  ```\n- STRIPE_KEY: the live Stripe secret\n'
  const TWO_BODY = OWNER_BODY.replace('- STRIPE_KEY: the live Stripe secret\n', '')
  const seedOwnerInputs = (body: string) => ({ seed: (world: World) => { world.issues.set(21, { title: 'Needs owner inputs', body, labels: ['story', 'approved'], state: 'OPEN', comments: [] }) } })
  type InputsRow = { state: { facts: { kind: string; need?: string; inputs?: Array<{ text: string }> } }; presentation: { label: string } }
  const read = async (rig: Rig): Promise<InputsRow> => (await (await fetch(`${rig.base}/api/rows/${encodeURIComponent(keyOf('story', 21))}`, { headers: auth })).json()) as InputsRow
  const comments = (rig: Rig): string[] => login(rig).filter((a) => a[0] === 'api' && a[1] === `repos/${REPO}/issues/21/comments`).map((a) => a.find((arg) => arg.startsWith('body=')) ?? '')

  it('the approve card reads three unanswered inputs', async () => {
    const rig = await startHub(seedOwnerInputs(OWNER_BODY))
    const row = await read(rig)
    expect(row.state.facts).toMatchObject({ kind: 'needs-owner', need: 'approve' })
    expect(row.state.facts.inputs).toHaveLength(3)
  })

  it('posts one comment starting **Answer:** Name: value, and the next read lists one input fewer', async () => {
    const rig = await startHub(seedOwnerInputs(OWNER_BODY))
    const done = await post(rig, keyOf('story', 21), 'answer-input', { input: 'Name', text: 'value' })
    expect(done.status).toBe(200)
    expect(comments(rig)).toEqual(['body=**Answer:** Name: value'])
    const row = await read(rig)
    expect(row.state.facts.inputs?.map((i) => i.text)).toEqual(['Apply the DNS change:', 'STRIPE_KEY: the live Stripe secret'])
    expect(row.presentation.label).toBe('Waiting on owner input: Apply the DNS change')
  })

  it('the row is ready once every input has an answer', async () => {
    const rig = await startHub(seedOwnerInputs(TWO_BODY))
    expect((await post(rig, keyOf('story', 21), 'answer-input', { input: 'Name', text: 'Acme' })).status).toBe(200)
    expect((await post(rig, keyOf('story', 21), 'answer-input', { input: 'Apply the DNS change', text: 'applied' })).status).toBe(200)
    expect((await read(rig)).state.facts.kind).toBe('ready')
  })

  it('refuses a secret input with 409 and writes nothing', async () => {
    const rig = await startHub(seedOwnerInputs(OWNER_BODY))
    const res = await post(rig, keyOf('story', 21), 'answer-input', { input: 'STRIPE_KEY', text: 'sk_live_123' })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { message: string }).message).toContain('secret card')
    expect(rig.calls).toEqual([])
  })

  it('refuses an input the row does not list with 409 and writes nothing', async () => {
    const rig = await startHub(seedOwnerInputs(OWNER_BODY))
    const res = await post(rig, keyOf('story', 21), 'answer-input', { input: 'Colour', text: 'blue' })
    expect(res.status).toBe(409)
    expect(rig.calls).toEqual([])
  })

  it('refuses a row with no owner inputs (a ready story) with 409 and writes nothing', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('story', 7), 'answer-input', { input: 'Name', text: 'value' })).status).toBe(409)
    expect(rig.calls).toEqual([])
  })

  it('rejects a body with no input or no text with 400', async () => {
    const rig = await startHub(seedOwnerInputs(OWNER_BODY))
    expect((await post(rig, keyOf('story', 21), 'answer-input', { text: 'value' })).status).toBe(400)
    expect((await post(rig, keyOf('story', 21), 'answer-input', { input: 'Name', text: '' })).status).toBe(400)
    expect(rig.calls).toEqual([])
  })
})

describe('the Flag verb on a needs card', () => {
  const needsKeys = async (rig: Rig): Promise<string[]> => {
    const res = await fetch(`${rig.base}/api/rows?section=needs-you&$limit=500`, { headers: auth })
    return ((await res.json()) as { data: Array<{ key: string }> }).data.map((r) => r.key)
  }
  const flagBody = { note: 'options are made up', cardText: 'Review items\nOption A `code`', bucket: 'quick' }

  it('files one issue in docketship/docketship with the note, card text, raw JSON, build and labels, and answers with its number', async () => {
    const rig = await startHub()
    const key = keyOf('story', 16)
    expect(await needsKeys(rig)).toContain(key)
    const done = await post(rig, key, 'flag', flagBody)
    expect(done.status).toBe(200)
    expect(((await done.json()) as { flaggedIssue: { number: number; url: string } }).flaggedIssue).toEqual({ number: 99, url: ISSUE_URL(99) })
    const creates = login(rig).filter((a) => a[0] === 'issue' && a[1] === 'create')
    expect(creates).toHaveLength(1)
    const args = creates[0] as string[]
    expect(args.slice(0, 4)).toEqual(['issue', 'create', '--repo', 'docketship/docketship'])
    expect(args[args.indexOf('--title') + 1]).toMatch(/^Flagged card: acme\/app#16 /)
    expect(args.filter((a, i) => args[i - 1] === '--label')).toEqual(['bug', 'flagged-card'])
    const body = args[args.indexOf('--body') + 1] as string
    expect(body.startsWith('The owner flagged this needs card as rendered wrong; find which source field or generator step produced it and fix the generator, then re-render the card.')).toBe(true)
    expect(body).toContain('options are made up')
    expect(body).toContain('Option A `code`')
    expect(body).toContain('Build: abc1234')
    expect(body).toContain(`Flagged at: ${NOW.toISOString()}`)
    expect(body).toContain('## Done when')
    // #4312: the flag files under the flagged-cards epic (7) and its body gets a Related section.
    expect(login(rig).map((a) => a.join(' '))).toContain('api repos/docketship/docketship/issues/7/sub_issues -X POST -F sub_issue_id=5000099')
    const patched = login(rig).find((a) => a[0] === 'api' && a.includes('PATCH') && a[1] === `repos/docketship/docketship/issues/99`)
    expect(patched?.find((a) => a.startsWith('body='))).toMatch(/\n## Related\n/)
    const json = /```json\n([\s\S]*?)\n```/.exec(body)?.[1] ?? ''
    expect(JSON.parse(json)).toMatchObject({ key, repo: REPO, number: 16, section: 'needs-you', bucketShown: 'quick', needsMatrixRule: expect.any(String) })
    expect(JSON.parse(json).decision).toHaveProperty('question')
  })

  // docketship#3339: after `docketship repo-rename`, the config's `repoAliases` points the hub's own-repo filing at the renamed repo, with no code change.
  it('files the issue in the renamed repo once the config lists the rename', async () => {
    setRepoAliases([{ from: 'docketship/docketship', to: 'docketship/docketship-dev' }])
    try {
      const rig = await startHub()
      const done = await post(rig, keyOf('story', 16), 'flag', flagBody)
      expect(done.status).toBe(200)
      const creates = login(rig).filter((a) => a[0] === 'issue' && a[1] === 'create')
      expect((creates[0] as string[]).slice(0, 4)).toEqual(['issue', 'create', '--repo', 'docketship/docketship-dev'])
    } finally {
      setRepoAliases([])
    }
  })

  it('creates the flagged-card label first, on the login', async () => {
    const rig = await startHub()
    await post(rig, keyOf('story', 16), 'flag', flagBody)
    expect(login(rig)[0]?.slice(0, 3)).toEqual(['label', 'create', 'flagged-card'])
  })

  it('hides the row from needs-you until its source hash changes, and keeps it readable by key', async () => {
    const rig = await startHub()
    const key = keyOf('story', 16)
    expect((await post(rig, key, 'flag', flagBody)).status).toBe(200)
    expect(await needsKeys(rig)).not.toContain(key)
    expect((await rowOf(rig, key)).status).toBe(200)
    // The stored hash is a source hash: change the store entry to a different hash and the card shows again.
    await rig.shared.putRecords('flagged', { [key]: { hash: 'older-source', at: NOW.toISOString() } })
    expect(await needsKeys(rig)).toContain(key)
  })

  // The owner, 2026-11-17: #3642's card stayed on screen after its thread started working again, and Flag answered 409 "is not on the needs page".
  // The card the owner flagged was real, so the issue is filed for a row in any section.
  it('files the issue for a row that left the needs page', async () => {
    const rig = await startHub()
    const res = await post(rig, keyOf('story', 7), 'flag', flagBody)
    expect(res.status).toBe(200)
    expect(login(rig).filter((a) => a[0] === 'issue' && a[1] === 'create')).toHaveLength(1)
  })

  it('rejects a body with no card text', async () => {
    const rig = await startHub()
    expect((await post(rig, keyOf('story', 16), 'flag', { note: 'x' })).status).toBe(400)
  })
})
