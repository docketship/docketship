import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore, writableSets } from '../../../packages/hub/src/index.ts'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { ROW_GITHUB_VERBS } from '../../../packages/hub/src/row-github-verbs.js'
import { createRowThreadVerbs } from '../../../packages/hub/src/row-thread-verbs.ts'
import { serviceSchemas } from '../../../packages/hub/src/schemas.ts'
import type { Facts } from '../../../src/core/model.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import { rebaseHeldText, rebaseText } from '../../../src/core/rebase-text.ts'
import { createPickerMirrorSource } from '../../../src/github-mirror/adapters/picker-source.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorPr } from '../../../src/github-mirror/types.js'
import type { GitHubPort } from '../../../src/ports/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createSharedReviewed } from '../../../src/state/shared-reviewed.js'
import { createSqliteStateStore } from '../../../src/state/sqlite-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { auth, BETA_IP, iso, issue, keyOf, post, REPO, rig, type Rig, stopRigs, threadOf, VENUS_IP, verb } from '../../helpers/hub-rig.js'
import { tmpDir } from '../../helpers/tmp.js'
import type { Server } from 'node:http'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

afterEach(stopRigs)
vi.setConfig({ testTimeout: 30_000 })

// ===== row-rebase-verb.test.ts =====
{
// The manual rebase press on a conflicting PR: `POST /api/rows/{id}:resolve-conflict` sends the row's thread the same
// instruction the hub's own conflict nudge sends. It never starts a thread and never touches a row that does not conflict.

const KEY = 'pr:acme/app#12'
const THREAD = 'dk.pr-thread.0001'
const MERGE_ASK = 'press Merge on PR 12 once CI is green'

const rowOf = (facts: Facts, ending = MERGE_ASK): PageRow => ({
  key: KEY,
  kind: 'pr',
  repo: 'acme/app',
  title: 'feat: a PR',
  url: 'https://github.com/acme/app/pull/12',
  presentation: { section: 'waiting', label: 'Red since the merge ask: merge conflict; Fix runs', actions: [] },
  annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false },
  state: {
    kind: 'busy',
    facts,
    work: {
      kind: 'ended',
      thread: { threadId: THREAD },
      ending: { kind: 'waiting-on', wait: { kind: 'james' }, text: ending },
      draining: false,
    },
  },
} as unknown as PageRow)

const rig = (facts: Facts, ending = MERGE_ASK) => {
  const command = vi.fn(async () => ({}))
  const verbs = createRowThreadVerbs({
    get: async () => rowOf(facts, ending),
    threads: { get: async () => undefined, command },
    now: () => new Date('2026-12-03T00:00:00.000Z'),
  })
  const press = (): Promise<PageRow> => verbs['resolve-conflict']({}, { recordId: encodeURIComponent(KEY) } as never)
  return { command, press }
}

describe('a conflicting PR row sends its thread back to rebase', () => {
  it('messages the row thread the rebase instruction', async () => {
    const { command, press } = rig({ kind: 'red', why: ['conflict'], base: 'develop' })
    await expect(press()).resolves.toMatchObject({ key: KEY })
    expect(command).toHaveBeenCalledWith(THREAD, 'message', rebaseText('develop'))
  })

  it('keeps the merge hold in force when the thread asked for the merge', async () => {
    const { command, press } = rig({ kind: 'red', why: ['conflict'], base: 'develop' }, 'merge hold: touches infra/** (once CI is green)')
    await expect(press()).resolves.toMatchObject({ key: KEY })
    expect(command).toHaveBeenCalledWith(THREAD, 'message', rebaseHeldText('develop'))
  })

  it('refuses a PR that only has red checks', async () => {
    const { command, press } = rig({ kind: 'red', why: ['checks'] })
    await expect(press()).rejects.toThrow(/does not conflict/)
    expect(command).not.toHaveBeenCalled()
  })

  it('refuses a conflict whose base branch is unknown', async () => {
    const { command, press } = rig({ kind: 'red', why: ['conflict'] })
    await expect(press()).rejects.toThrow(/names no base branch/)
    expect(command).not.toHaveBeenCalled()
  })
})
}

// ===== row-rerun-checks.test.ts =====
{
// docketship#4112: Re-run checks on a red PR. `gh run rerun` re-runs a pull_request run at its original merge commit with its original event payload, so a rerun still reads the workflow file
// and PR body of the first run, not a checker changed on the base branch since. The verb pushes an empty commit onto the PR's head branch instead, which starts a fresh pull_request run.
// The verb says it cannot (4xx, nothing written) for a PR from a fork and for a PR whose head moved after the page read.

const ADDR = REPO.toLowerCase()
const HEAD = 'b'.repeat(40)
const MOVED = 'c'.repeat(40)
const TREE = 'd'.repeat(40)
const NEW_COMMIT = 'e'.repeat(40)
const prKey = `pr:${REPO}#91`
const red: MirrorPr = {
  number: 91, title: 'feat: pr 91', state: 'open', draft: false, headSha: HEAD, headRef: 'feature/pr-91', baseRef: 'develop', updatedAt: '2026-11-06T11:00:00Z', labels: [], checks: 'failure',
  ext: { url: `https://github.com/${REPO}/pull/91`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: [], filesTruncated: false },
}
const seed = { issues: [issue(7)], prs: [red], policy: { [ADDR]: { ...DEFAULT_REPO_POLICY, risk: 'some' as const } } }

/** A `gh` that records each call and answers the PR read, the commit read and the two writes of an empty commit. */
const recordingGh = (calls: string[][], pr: { headRefOid?: string; isCrossRepository?: boolean } = {}) => ({
  async run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
    calls.push([...args])
    const line = args.join(' ')
    if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ state: 'OPEN', headRefName: 'feature/pr-91', headRefOid: pr.headRefOid ?? HEAD, isCrossRepository: pr.isCrossRepository ?? false, isDraft: false, mergeable: 'MERGEABLE', labels: [], baseRefName: 'develop', closingIssuesReferences: [] }), stderr: '' }
    if (args[0] === 'api' && line.includes(`git/commits/${HEAD}`)) return { stdout: `${TREE}\n`, stderr: '' }
    if (args[0] === 'api' && line.includes('git/commits') && line.includes('tree=')) return { stdout: `${NEW_COMMIT}\n`, stderr: '' }
    if (args[0] === 'repo' && args[1] === 'view') return { stdout: JSON.stringify({ defaultBranchRef: { name: 'develop' } }), stderr: '' }
    if (args[0] === 'api' && args.some((a) => a.endsWith('contents/.github/docketship.yml'))) throw Object.assign(new Error('HTTP 404'), { stdout: 'HTTP/2.0 404 Not Found\r\n\r\n' })
    if (args[0] === 'run' && args[1] === 'list') return { stdout: JSON.stringify([{ databaseId: 11, status: 'completed', conclusion: 'failure' }]), stderr: '' }
    return { stdout: '', stderr: '' }
  },
})
const writes = (calls: string[][]): string[][] => calls.filter((c) => (c[0] === 'run' && c[1] === 'rerun') || (c[0] === 'api' && (c.includes('-X') || c.includes('-f') || c.includes('-F')) && !c.includes('graphql')))

describe('Re-run checks on a red PR', () => {
  it('pushes one empty commit onto the head branch, a fast-forward from the live head, and reruns no workflow run', async () => {
    const calls: string[][] = []
    const r = await rig({ ...seed, gh: recordingGh(calls) })
    const res = await post(r, prKey, 'rerun-checks', { headSha: HEAD })
    expect(res.status).toBe(200)
    const written = writes(calls)
    expect(written).toHaveLength(2)
    const [commit, ref] = written as [string[], string[]]
    expect(commit.join(' ')).toContain(`repos/${REPO}/git/commits`)
    expect(commit).toContain(`tree=${TREE}`)
    expect(commit).toContain(`parents[]=${HEAD}`)
    expect(ref.join(' ')).toContain(`repos/${REPO}/git/refs/heads/feature/pr-91`)
    expect(ref).toContain('PATCH')
    expect(ref).toContain(`sha=${NEW_COMMIT}`)
    expect(ref).toContain('force=false')
    expect(calls.some((c) => c[0] === 'run' && c[1] === 'rerun')).toBe(false)
  })

  it('says it cannot for a PR from a fork, and writes nothing', async () => {
    const calls: string[][] = []
    const r = await rig({ ...seed, gh: recordingGh(calls, { isCrossRepository: true }) })
    const res = await post(r, prKey, 'rerun-checks', { headSha: HEAD })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { message: string }).message).toContain('fork')
    expect(writes(calls)).toEqual([])
  })

  it('says it cannot when the PR head moved after the page read, and writes nothing', async () => {
    const calls: string[][] = []
    const r = await rig({ ...seed, gh: recordingGh(calls, { headRefOid: MOVED }) })
    const res = await post(r, prKey, 'rerun-checks', { headSha: HEAD })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { message: string }).message).toContain('head moved')
    expect(writes(calls)).toEqual([])
  })
})

describe('every GitHub write verb of the rows service is declared on the hub', () => {
  it.each(ROW_GITHUB_VERBS)('%s is not answered 405 (docketship#4112: rerun-checks was missing from schemas.ts and auth-routes.ts)', async (name) => {
    const r = await rig({ ...seed, gh: recordingGh([]) })
    expect((await post(r, `pr:${REPO}#999`, name, {})).status).not.toBe(405)
  })
})
}

// ===== row-open.test.ts =====
{
// Ported from the bridge's `open` action tests: `POST /api/rows/{id}:open` sends the agent link's `open` command for the row's current thread. The rig is
// tests/helpers/hub-rig.ts (a hub plus two fake agents). The t3code:// link itself is built and checked on the agent (tests/unit/open-thread.test.ts).

const opens = (r: Rig) => r.machines.beta?.inbox.filter((m) => m.kind === 'open') ?? []

describe('rows/{id}:open', () => {
  it('opens the thread of a row whose thread is asking James a question, with no 409', async () => {
    const r = await rig({ betaThreads: [threadOf(8, 'p-beta', { openUserInput: { text: 'Which backoff?', askedAt: '2026-11-06T11:59:00.000Z' } })] })
    const res = await verb(r, 8, 'open')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: keyOf(8) })
    expect(opens(r)).toMatchObject([{ kind: 'open', threadId: threadOf(8, 'p-beta').threadId }])
  })

  it('answers ten concurrent presses, each sending its own open command', async () => {
    const r = await rig()
    const statuses = (await Promise.all(Array.from({ length: 10 }, () => verb(r, 8, 'open')))).map((res) => res.status)
    expect(statuses).toEqual(Array(10).fill(200))
    expect(opens(r)).toHaveLength(10)
  })

  it('answers 409 and sends nothing for a row with no thread', async () => {
    const r = await rig()
    const res = await verb(r, 7, 'open')
    expect(res.status).toBe(409)
    expect(opens(r)).toEqual([])
  })

  it('answers with the agent failure when the agent cannot open the thread', async () => {
    const r = await rig()
    r.machines.beta!.failCommand = (command) => (command.kind === 'open' ? { code: 'internal', message: 'open exited 1' } : undefined)
    const res = await verb(r, 8, 'open')
    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(JSON.stringify(await res.json())).toContain('open exited 1')
  })

  it('answers 503 when the agent does not know T3\'s environment id yet', async () => {
    const r = await rig()
    r.machines.beta!.failCommand = (command) => (command.kind === 'open' ? { code: 't3-unreachable', message: 'T3 environment id is not known yet' } : undefined)
    expect((await verb(r, 8, 'open')).status).toBe(503)
  })

  describe('from the viewer\'s machine', () => {
    const venusOpens = (r: Rig) => r.machines.venus?.inbox.filter((m) => m.kind === 'open') ?? []
    const venusRig = () => rig({ issues: [7, 8, 9, 10, 12].map((n) => issue(n)), venusThreads: [threadOf(12, 'p-venus')] })
    const openFrom = (r: Rig, forwardedFor: string | undefined) =>
      fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(12))}:open`, { method: 'POST', headers: { ...auth, ...(forwardedFor === undefined ? {} : { 'X-Forwarded-For': forwardedFor }) }, body: '{}' })

    it('sends open to the agent whose tailnet address is the last X-Forwarded-For hop, with the holder\'s environment id', async () => {
      const r = await venusRig()
      const res = await openFrom(r, `203.0.113.9, ${BETA_IP}`)
      expect(res.status).toBe(200)
      expect(opens(r)).toMatchObject([{ kind: 'open', threadId: threadOf(12, 'p-venus').threadId, environmentId: 'env-venus' }])
      expect(venusOpens(r)).toEqual([])
    })

    it('falls back to the holder\'s agent for an address no agent reported, and logs the fallback once per address', async () => {
      const lines: string[] = []
      const r = await rig({ issues: [7, 8, 9, 10, 12].map((n) => issue(n)), venusThreads: [threadOf(12, 'p-venus')], hubOver: { log: (line: string) => lines.push(line) } })
      expect((await openFrom(r, '100.64.9.9')).status).toBe(200)
      expect((await openFrom(r, '100.64.9.9')).status).toBe(200)
      expect(venusOpens(r)).toHaveLength(2)
      expect(opens(r)).toEqual([])
      expect(lines.filter((l) => l.includes('100.64.9.9'))).toHaveLength(1)
    })

    it('sends to the holder when the viewer is on the holder\'s own machine', async () => {
      const r = await venusRig()
      await openFrom(r, VENUS_IP)
      expect(venusOpens(r)).toHaveLength(1)
    })
  })
})
}

// ===== row-discuss.test.ts =====
{
// docketship#3266: `POST /api/rows/{id}:discuss` on a needs-you row. A row with no thread starts one discussion thread whose first message holds the card's question, the brief parts and the
// investigate-only rule. A row with a live thread launches nothing and answers with that thread's `threadUrl`.

const PARKED = '## Done when\n- [ ] it works\n\n## Parked\n\n- Which retry cap does Login retry use?\n'
const BRIEF = '<!-- docketship:brief {} -->\n## For James\n- What: pick the retry cap for Login retry.\n- Why James: the cap changes what users see.\n- Evidence: no test covers the cap.\n- Recommendation: 3, because the API limit is 5 per minute.\n- Options: 3 or 5.'
const parked = (number: number) => issue(number, { title: 'Login retry', body: PARKED, labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }, { name: 'needs-decision', color: 'd93f0b' }], comments: [{ id: 1, body: BRIEF, createdAt: '2026-11-04T08:30:00Z', author: 'bot' }] as never })

const rowOf = async (r: Awaited<ReturnType<typeof rig>>, key: string): Promise<Record<string, any>> => {
  const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}`, { headers: { Authorization: 'Bearer test-token' } })
  return (await res.json()) as Record<string, any>
}

describe('rows/{id}:discuss', () => {
  it('lists discuss on a parked story row that has no thread', async () => {
    const r = await rig({ issues: [parked(1001)], betaThreads: [], venusThreads: [] })
    const row = await rowOf(r, keyOf(1001))
    expect(row.presentation.section).toBe('needs-you')
    expect(row.presentation.actions.map((a: { op: string }) => a.op)).toContain('discuss')
    expect(row.threadUrl).toBeNull()
  })

  it('launches one discussion thread whose first message holds the question, the brief parts and the investigate-only rule', async () => {
    const r = await rig({ issues: [parked(1001)], betaThreads: [], venusThreads: [] })
    const res = await post(r, keyOf(1001), 'discuss')
    expect(res.status, await res.clone().text()).toBe(200)
    const launches = r.machines.beta?.launches ?? []
    expect(launches).toHaveLength(1)
    expect(launches[0]).toMatchObject({ launch: { subjectKey: keyOf(1001), kind: 'discuss' }, worktree: { prepare: { branchPrefix: 'discuss' } } })
    const brief = launches[0]?.brief ?? ''
    expect(brief).toContain('Which retry cap does Login retry use?')
    expect(brief).toContain('pick the retry cap for Login retry.')
    expect(brief).toContain('the cap changes what users see.')
    expect(brief).toContain('3, because the API limit is 5 per minute.')
    expect(brief).toMatch(/investigate and answer only/i)
    expect(brief).toMatch(/no edits, commits, pushes, merges/i)
    expect(brief).toContain('What else do you need to know to decide this?')
    expect(brief).toContain(`https://github.com/${REPO}/issues/1001`)
  })

  it('launches nothing on a row with a live thread and answers with its threadUrl', async () => {
    const ended = threadOf(1001, 'p-beta', {
      runs: [{ status: 'completed', ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: 'run-1001' }],
      messages: [
        { id: 'm2', role: 'assistant', createdAt: iso('2026-11-06T11:59:00Z'), text: 'Which retry cap does Login retry use?\n\nWAITING ON JAMES: pick the retry cap', streaming: false, createdBy: null },
        { id: 'm1', role: 'user', createdAt: iso('2026-11-06T11:58:10Z'), text: 'Work story 1001', streaming: false, createdBy: null },
      ],
    })
    const r = await rig({ issues: [parked(1001)], betaThreads: [ended], venusThreads: [] })
    const before = await rowOf(r, keyOf(1001))
    expect(before.threadUrl).toMatch(/^t3code:\/\/threads\/env-beta\//)
    expect(before.presentation.actions.map((a: { op: string }) => a.op)).toContain('discuss')
    const res = await post(r, keyOf(1001), 'discuss')
    expect(res.status, await res.clone().text()).toBe(200)
    const answer = (await res.json()) as Record<string, any>
    expect(answer.threadUrl).toBe(before.threadUrl)
    expect(r.machines.beta?.launches).toEqual([])
    expect(r.machines.venus?.launches).toEqual([])
  })

  it('answers a row outside needs-you with a 409 and launches nothing', async () => {
    const r = await rig({ issues: [issue(7)], betaThreads: [], venusThreads: [] })
    const res = await post(r, keyOf(7), 'discuss')
    expect(res.status).toBe(409)
    expect(r.machines.beta?.launches).toEqual([])
  })
})
}

// ===== row-files.test.ts =====
{
// docketship#4216: `GET /api/rows/{id}/files` lists the file names of a PR row's pull request, every page of GitHub's pulls/files read, for the line-comment box's file choices.
// No test reaches GitHub: a fake `gh` answers each page of the read.

const TOKEN = 'test-token'
const REPO = 'acme/app'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const NOW = new Date('2026-11-25T12:00:00.000Z')
const PR_NUMBER = 40

const pr = (number: number): MirrorPr => ({ number, title: `feat: pr ${number}`, state: 'open', draft: false, baseRef: 'develop', headRef: `story/${number}-x`, headSha: 'a'.repeat(40), updatedAt: '2026-11-24T09:00:00Z', labels: [], checks: 'success' } as unknown as MirrorPr)

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

const startHub = async (pages: unknown[][] | 'fail'): Promise<{ base: string; ghCalls: string[][] }> => {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  await mirror.saveIssues(REPO, [], [], [])
  await mirror.savePrs(REPO, [pr(PR_NUMBER)], [PR_NUMBER], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  const github = createHubGithub({ store: state, repos: [REPO] })
  const ghCalls: string[][] = []
  const gh: Pick<GitHubPort, 'run'> = {
    run: async (args) => {
      ghCalls.push([...args])
      if (pages === 'fail') throw new Error('gh: HTTP 502')
      const page = Number(/[?&]page=(\d+)/.exec(String(args[1]))?.[1] ?? '1')
      return { stdout: JSON.stringify(pages[page - 1] ?? []), stderr: '' }
    },
  }
  const reviewed = createSharedReviewed({ store: writableSets(state, ['reviewed'], ['ledger:changes']), now: () => NOW })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 2000, log: () => undefined, newId: () => 'req-1' })
  const app = createHubApp({ token: TOKEN, version: '1', github, link, allowCommands: true, rows: { now: () => NOW, viewer: () => ({ login: 'example-owner', role: 'maintainer' }) }, githubWrites: { gh, reviewed } })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return { base, ghCalls }
}

const filesUrl = (base: string, key: string): string => `${base}/api/rows/${encodeURIComponent(key)}/files`
const names = (from: number, to: number): string[] => Array.from({ length: to - from }, (_, i) => `src/file-${from + i}.ts`)

describe('docketship#4216: rows/{id}/files', () => {
  it('is declared as a service', () => {
    expect(Object.keys(serviceSchemas)).toContain('rows/:id/files')
  })

  it('lists every changed file of the PR, reading past the first 100', async () => {
    const { base } = await startHub([names(0, 100).map((filename) => ({ filename })), names(100, 130).map((filename) => ({ filename }))])
    const res = await fetch(filesUrl(base, `pr:${REPO}#${PR_NUMBER}`), { headers: auth })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { files: string[] }
    expect(body.files).toEqual(names(0, 130))
  })

  it('answers 400 for a row that is not a PR', async () => {
    const { base } = await startHub([[]])
    expect((await fetch(filesUrl(base, `story:${REPO}#7`), { headers: auth })).status).toBe(400)
  })

  it('answers a gateway error when GitHub cannot be read, so the page falls back to a typed file', async () => {
    const { base } = await startHub('fail')
    expect((await fetch(filesUrl(base, `pr:${REPO}#${PR_NUMBER}`), { headers: auth })).status).toBeGreaterThanOrEqual(500)
  })

  it('refuses a request with no token', async () => {
    const { base } = await startHub([[]])
    expect((await fetch(filesUrl(base, `pr:${REPO}#${PR_NUMBER}`))).status).toBe(401)
  })
})
}

// ===== row-snooze-rows.test.ts =====
{
// #315, ported from the bridge's snooze action tests: `rows/{id}:snooze` and `:unsnooze` move the row into the snoozed section and back, the record carries the until and the row
// fingerprint, a snooze survives a hub restart over the same store, and a row whose disposition changed while it was snoozed wakes. The rig is tests/helpers/hub-rig.ts.

interface RowShape { key: string; presentation: { section: string }; annotations: { snoozed: { until: string | null } | null }; state: { facts: { kind: string } } }
const rowOf = async (r: Rig, story = 7): Promise<RowShape> => (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(story))}`, { headers: auth })).json()) as RowShape
/** Polls the row in 20 ms steps until `done` holds (the hub follows the shared store on a poll), then returns it. */
async function rowWhen(r: Rig, done: (row: RowShape) => boolean, story = 7): Promise<RowShape> {
  let row = await rowOf(r, story)
  for (let attempt = 0; attempt < 150 && !done(row); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    row = await rowOf(r, story)
  }
  return row
}
const FUTURE = '2030-01-01T00:00:00.000Z'

describe('rows/{id}:snooze and :unsnooze move a row between sections', () => {
  it('moves the row to the snoozed section, and unsnooze brings it back', async () => {
    const r = await rig()
    expect((await rowOf(r)).presentation.section).toBe('ready')
    const snoozed = await verb(r, 7, 'snooze', { until: null })
    expect(snoozed.status).toBe(200)
    const after = (await snoozed.json()) as RowShape
    expect(after.annotations.snoozed).toEqual({ until: null })
    expect(after.presentation.section).toBe('snoozed')
    expect((await rowOf(r)).presentation.section).toBe('snoozed')
    const woken = await verb(r, 7, 'unsnooze')
    expect(woken.status).toBe(200)
    expect(((await woken.json()) as RowShape).presentation.section).toBe('ready')
    expect(await r.raw.getRecords('snooze', [keyOf(7)])).toEqual({})
  })

  it('records the until a request names with the ready fingerprint, and the row carries the until', async () => {
    const r = await rig()
    const res = await verb(r, 7, 'snooze', { until: FUTURE })
    expect(res.status).toBe(200)
    expect((await rowOf(r)).annotations.snoozed).toEqual({ until: FUTURE })
    expect((await r.raw.getRecords('snooze', [keyOf(7)]))[keyOf(7)]).toEqual({ subjectKey: keyOf(7), until: FUTURE, fingerprint: 'ready' })
  })

  it('answers 400 naming the problem for a past until and a date that does not parse, and writes no snooze', async () => {
    const r = await rig()
    const past = await verb(r, 7, 'snooze', { until: '2020-01-01T09:00:00-04:00' })
    expect(past.status).toBe(400)
    expect(JSON.stringify(await past.json())).toContain('is in the past')
    const junk = await verb(r, 7, 'snooze', { until: 'banana' })
    expect(junk.status).toBe(400)
    expect(JSON.stringify(await junk.json())).toContain('is not a date')
    expect(await r.raw.getRecords('snooze', [keyOf(7)])).toEqual({})
    expect((await rowOf(r)).presentation.section).toBe('ready')
  })

  it('keeps the snooze across a hub restart over the same store', async () => {
    // A memory store is cleared when its hub stops, so the restart runs over a sqlite file.
    const path = join(tmpDir('row-snooze-'), 'state.db')
    const first = await rig({ store: createSqliteStateStore({ path }) })
    expect((await verb(first, 7, 'snooze', { until: null })).status).toBe(200)
    await first.hub.stop()
    const second = await rig({ store: createSqliteStateStore({ path }) })
    expect((await rowWhen(second, (row) => row.presentation.section === 'snoozed')).presentation.section).toBe('snoozed')
  })

  it('wakes the row when its disposition changed while it was snoozed', async () => {
    const r = await rig()
    expect((await verb(r, 7, 'snooze', { until: null })).status).toBe(200)
    expect((await rowOf(r)).presentation.section).toBe('snoozed')
    // Story 7 now waits on open story 5 and has no epic, so its facts are no longer the `ready` the snooze recorded. The save bumps the mirror version the hub's rows watch.
    const source = createPickerMirrorSource({ store: createStateStoreMirrorStore({ store: withKeyPrefix(r.raw, 'hub:') }) })
    const graphIssue = (number: number, extra: Record<string, unknown> = {}) => ({
      number, title: `Story ${number}`, state: 'OPEN' as const, stateReason: null, body: `## Done when\n- [ ] it works (${number})\n`, url: `https://github.com/${REPO}/issues/${number}`,
      updatedAt: '2026-11-04T08:00:00Z', labels: ['story', 'approved'], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [], ...extra,
    })
    await source.save(REPO, { etag: null, graph: { repo: REPO, defaultBranch: 'develop', issues: [graphIssue(7, { blockedBy: { total: 1, nodes: [{ number: 5, state: 'OPEN' }] } }), graphIssue(8)] } } as never)
    const row = await rowWhen(r, (shown) => shown.state.facts.kind !== 'ready')
    expect(row.state.facts.kind).not.toBe('ready')
    expect(row.presentation.section).not.toBe('snoozed')
    expect(row.annotations.snoozed).toBeNull()
  })
})
}
