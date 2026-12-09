// docketship#4481: over `GET /api/rows`, the story whose Run step a post-merge run waits on (record `waiting`) is a needs-you card that names the repo, the PR and the Run step, for an open and for a closed story.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp, createHubGithub } from '../../../packages/hub/src/index.ts'
import type { AutomationRecord, LedgerSnapshot } from '../../../src/core/model.js'
import { runCommentText, type RunStep } from '../../../src/core/run-step.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import type { GitHubPort } from '../../../src/ports/types.js'
import { deployWaitKeeper } from '../../../src/core/deploy-wait.js'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const SHA = 'f31b080'.padEnd(40, '0')
const NOW = new Date('2026-11-27T12:00:00.000Z')
const auth = { Authorization: `Bearer ${TOKEN}` }
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
const STEP: RunStep = { when: { kind: 'after-merge', pr: 40, base: 'develop' }, where: { machine: 'deploy-host', repo: REPO, ref: 'develop', dir: 'infra' }, command: 'pulumi up --stack prod', changes: 'the prod stack' }

const story = (number: number, over: Partial<MirrorIssue> = {}): MirrorIssue => ({
  number, title: `Story ${number}`, state: 'open', stateReason: null, body: `About ${number}.\n\n## Done when\n- [ ] it works (${number})\n`, url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-27T08:00:00Z', createdAt: '2026-11-20T08:00:00Z', labels: [{ name: 'approved' }], comments: [{ id: 1, body: runCommentText(STEP), createdAt: '2026-11-26T08:00:00Z' }], ...over,
})
const record = (rule: AutomationRecord['rule'], value: string | null, key = SHA): AutomationRecord => ({ threadId: `pr:${REPO}#40`, rule, key, value, at: '2026-11-27T08:01:00Z' })
const waiting = [record('post-merge-intent', JSON.stringify({ repo: REPO, pr: 40, repoDir: '/repo/app' })), record('post-merge', null), record('post-merge', 'waiting')]

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

async function serve(issues: MirrorIssue[], automation: AutomationRecord[], now: () => Date): Promise<() => Promise<PageRow[]>> {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  await mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, META)
  const ledger: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation }
  const app = createHubApp({ token: TOKEN, version: '1', github: createHubGithub({ store: state, repos: [REPO] }), rows: { now, ledger: () => ledger } })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return async () => {
    const res = await fetch(`${base}/api/rows?$limit=100`, { headers: auth })
    expect(res.status).toBe(200)
    return ((await res.json()) as { data: PageRow[] }).data
  }
}

const rows = async (issues: MirrorIssue[], automation: AutomationRecord[]): Promise<PageRow[]> => (await serve(issues, automation, () => NOW))()

describe('the row of a story whose post-merge run waits on a deploy', () => {
  for (const [name, issue] of [['an open story', story(8)], ['a closed story', story(8, { state: 'closed', stateReason: 'completed', closedAt: '2026-11-27T08:00:00Z' })]] as const) {
    it(`is a needs-you card naming the repo, the PR and the Run step for ${name}`, async () => {
      const row = (await rows([issue], waiting)).find((r) => r.key === `story:${REPO}#8`)
      expect(row?.presentation.section).toBe('needs-you')
      expect(row?.presentation.decision?.question).toContain(`${REPO}#40`)
      expect(row?.presentation.decision?.why).toContain('pulumi up --stack prod')
      expect(row?.presentation.decision?.deployWait).toEqual({ repo: REPO, pr: 40, mergeSha: SHA, command: 'pulumi up --stack prod' })
    })
  }

  it('leaves the card off once the merge sha recorded ok', async () => {
    const row = (await rows([story(8)], [...waiting, record('post-merge', 'ok')])).find((r) => r.key === `story:${REPO}#8`)
    expect(row?.presentation.decision?.deployWait).toBeUndefined()
  })

  it('docketship#4536: shows the card for a closed story whose Run step writes the repo in another case', async () => {
    const upperStep = { ...STEP, where: { ...STEP.where, repo: 'ACME/APP' } }
    const upper = story(8, { state: 'closed', stateReason: 'completed', closedAt: '2026-11-27T08:00:00Z', comments: [{ id: 1, body: runCommentText(upperStep), createdAt: '2026-11-26T08:00:00Z' }] })
    const row = (await rows([upper], waiting)).find((r) => r.key === `story:${REPO}#8`)
    expect(row?.presentation.decision?.deployWait).toEqual({ repo: REPO, pr: 40, mergeSha: SHA, command: 'pulumi up --stack prod' })
  })
})

// docketship#4513: a backfill pass drops a closed story once it is 30 days quiet; a story whose merge sha still waits on a deploy keeps its row, so the card does not vanish.
const QUIET = new Date(NOW.getTime() - 31 * 86_400_000).toISOString()

/** A hub that backfills through fakes (no `gh`, no network): the mirror holds `issues`, one backfill pass runs at NOW, and `GET /api/rows` reads the result. */
async function rowsAfterBackfill(issues: MirrorIssue[], automation: AutomationRecord[]): Promise<PageRow[]> {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  await mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, META)
  const ledger: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation }
  const gh: Pick<GitHubPort, 'run'> = { run: async (args) => ({ stdout: (args.at(-1) ?? '').includes('/issues?since=') ? 'HTTP/2.0 200 OK\r\n\r\n[]' : '{}', stderr: '' }) }
  const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_token', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'ghs_token', expiresAt: NOW.getTime() + 3_600_000, cached: true }) }
  const github = createHubGithub({
    store: state, gh, broker, repos: [REPO], now: () => NOW.getTime(),
    keepClosed: deployWaitKeeper((subject) => ledger.automation.filter((r) => r.threadId === subject)),
    readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
  })
  expect((await github.refreshRepo(REPO)).issues).toBe(true)
  const app = createHubApp({ token: TOKEN, version: '1', github, rows: { now: () => NOW, ledger: () => ledger } })
  const { server, base } = await listenHub(app)
  servers.push(server)
  const res = await fetch(`${base}/api/rows?$limit=100`, { headers: auth })
  expect(res.status).toBe(200)
  return ((await res.json()) as { data: PageRow[] }).data
}

describe('the row of a closed story 31 days quiet after a backfill pass (docketship#4513)', () => {
  const closed = story(8, { state: 'closed', stateReason: 'completed', closedAt: QUIET, updatedAt: QUIET })

  it('stays a needs-you card with the deploy card while its merge sha waits on a deploy', async () => {
    const row = (await rowsAfterBackfill([closed], waiting)).find((r) => r.key === `story:${REPO}#8`)
    expect(row?.presentation.section).toBe('needs-you')
    expect(row?.presentation.decision?.deployWait).toEqual({ repo: REPO, pr: 40, mergeSha: SHA, command: 'pulumi up --stack prod' })
  })

  it('leaves the mirror once its merge sha recorded ok, as before', async () => {
    const rows = await rowsAfterBackfill([closed], [...waiting, record('post-merge', 'ok')])
    expect(rows.find((r) => r.key === `story:${REPO}#8`)).toBeUndefined()
  })
})

// docketship#4798: a wait with no Run step (the hub's build lacks the merge, #4643; another repo's deployments hold no successful one with it, #4780) is raised once its first wait is more than 24 hours old.
const OLD = '2026-11-26T08:01:00.000Z' // 28 hours before NOW
const at = (rule: AutomationRecord['rule'], value: string | null, time: string): AutomationRecord => ({ ...record(rule, value), at: time })
const oldWaiting = [at('post-merge-intent', JSON.stringify({ repo: REPO, pr: 40, repoDir: '/repo/app' }), OLD), at('post-merge', null, OLD), at('post-merge', 'waiting', OLD), at('post-merge', null, '2026-11-27T11:00:00.000Z'), at('post-merge', 'waiting', '2026-11-27T11:00:00.000Z')]
const mergedPr = { prs: [{ number: 40, state: 'MERGED', baseRefName: 'develop', body: 'Closes #8' }], blockedBy: { total: 0, nodes: [] } }
const merged = (number: number, over: Partial<MirrorIssue> = {}): MirrorIssue => story(number, { comments: [], ext: mergedPr, state: 'closed', stateReason: 'completed', closedAt: '2026-11-26T08:00:00Z', ...over })
const NO_STEP_WAIT = { repo: REPO, pr: 40, mergeSha: SHA }

describe('the row of a story whose post-merge run waits on a deploy and has no Run step (docketship#4798)', () => {
  for (const [name, issue] of [['a closed story', merged(8)], ['an open story', merged(8, { state: 'open', stateReason: null, closedAt: null })]] as const) {
    it(`is a needs-you card naming the repo, the PR and the merge sha for ${name} once the first wait is more than 24 hours old`, async () => {
      const row = (await rows([issue], oldWaiting)).find((r) => r.key === `story:${REPO}#8`)
      expect(row?.presentation.section).toBe('needs-you')
      expect(row?.presentation.decision?.question).toContain(`${REPO}#40`)
      expect(row?.presentation.decision?.why).toContain(SHA.slice(0, 7))
      expect(row?.presentation.decision?.deployWait).toEqual(NO_STEP_WAIT)
      expect(row?.presentation.decision?.run).toBeUndefined()
      expect(row?.presentation.actions.map((a) => a.op)).toContain('thread-on-this')
      expect(row?.presentation.actions.map((a) => a.op)).not.toContain('answer-with-text')
    })
  }

  it('shows no card while the first wait is 24 hours old or younger', async () => {
    const young = oldWaiting.map((r) => ({ ...r, at: '2026-11-26T12:00:00.000Z' })) // exactly 24 hours before NOW
    const row = (await rows([merged(8)], young)).find((r) => r.key === `story:${REPO}#8`)
    expect(row?.presentation.decision?.deployWait).toBeUndefined()
  })

  it('shows the card when the clock passes 24 hours with no new record', async () => {
    const clock = { now: new Date('2026-11-27T08:00:00.000Z') }
    const get = await serve([merged(8)], oldWaiting.slice(0, 3), () => clock.now)
    const waitOf = async (): Promise<unknown> => (await get()).find((r) => r.key === `story:${REPO}#8`)?.presentation.decision?.deployWait
    expect(await waitOf()).toBeUndefined()
    clock.now = NOW
    expect(await waitOf()).toEqual(NO_STEP_WAIT)
  })

  for (const outcome of ['ok', 'none', 'escalated', 'failed']) {
    it(`shows no card once a later run of the merge sha recorded ${outcome}`, async () => {
      const row = (await rows([merged(8)], [...oldWaiting, at('post-merge', outcome, '2026-11-27T11:30:00.000Z')])).find((r) => r.key === `story:${REPO}#8`)
      expect(row?.presentation.decision?.deployWait).toBeUndefined()
    })
  }

  it('shows no card on a story whose list holds the PR unmerged', async () => {
    const open = merged(8, { state: 'open', stateReason: null, closedAt: null, ext: { prs: [{ ...mergedPr.prs[0], state: 'CLOSED' }], blockedBy: { total: 0, nodes: [] } } })
    const row = (await rows([open], oldWaiting)).find((r) => r.key === `story:${REPO}#8`)
    expect(row?.presentation.decision?.deployWait).toBeUndefined()
  })

  it('leaves the wait to the story that holds the Run step when one of the PR\'s stories has one', async () => {
    const served = await rows([merged(8), merged(9, { comments: story(9).comments })], oldWaiting)
    expect(served.find((r) => r.key === `story:${REPO}#9`)?.presentation.decision?.deployWait).toEqual({ ...NO_STEP_WAIT, command: STEP.command })
    expect(served.find((r) => r.key === `story:${REPO}#8`)?.presentation.decision?.deployWait).toBeUndefined()
  })

  it('leaves a story that already asks the owner another question with that card', async () => {
    const parked = merged(8, { state: 'open', stateReason: null, closedAt: null, labels: [{ name: 'approved' }, { name: 'needs-decision' }], body: 'About 8.\n\n## Done when\n- [ ] it works (8)\n\n## Parked\n- Which stack should the deploy use?\n' })
    const epic = story(1, { comments: [], labels: [{ name: 'epic' }], body: 'Epic.' })
    const row = (await rows([epic, { ...parked, parent: { number: 1, state: 'open', labels: ['epic'] } }], oldWaiting)).find((r) => r.key === `story:${REPO}#8`)
    expect(row?.presentation.section).toBe('needs-you')
    expect(row?.presentation.decision?.question).toContain('Which stack should the deploy use?')
    expect(row?.presentation.decision?.deployWait).toBeUndefined()
  })

  it('stays on a closed story 31 days quiet after a backfill pass', async () => {
    const quiet = merged(8, { closedAt: QUIET, updatedAt: QUIET })
    const row = (await rowsAfterBackfill([quiet], oldWaiting)).find((r) => r.key === `story:${REPO}#8`)
    expect(row?.presentation.decision?.deployWait).toEqual(NO_STEP_WAIT)
  })
})
