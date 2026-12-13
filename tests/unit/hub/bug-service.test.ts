// docketship#2980 (reqts/picker-home-redesign.md, piece 5): the hub's `bugs` service. `GET /api/bugs?repo=<repo>` answers `bugList`'s listed, hidden, found and fixed for a repo, built from the mirror's
// issues, the ledger's Fix launches and each launch thread's `settledAt`. `POST /api/bugs:retier` writes the issue's `tier:*` labels through `retierLabels`. Merged PRs come from one source: `gh pr list
// --state merged` closing references (`ghMergedPrs`). The mirror and the `gh` runner are fakes; no test touches Redis, `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createRowWrites } from '../../../packages/hub/src/row-writes.ts'
import { ghMergedPrs } from '../../../packages/hub/src/bug-service.ts'
import { readSharedPrefs } from '../../../packages/hub/src/settings-services.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import type { LaunchRecord, LedgerSnapshot } from '../../../src/core/model.ts'
import type { MergedPr } from '../../../src/core/bug-budget.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { labelNamed } from '../../../src/core/docketship-labels.ts'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const REPO = 'acme/app'
const NOW = new Date('2026-11-10T12:00:00Z')
const DAY = 86_400_000
const ago = (days: number): string => new Date(NOW.getTime() - days * DAY).toISOString()
const key = (n: number): string => `story:${REPO}#${n}`

const issue = (number: number, over: Partial<MirrorIssue> = {}): MirrorIssue => ({
  number, title: `bug ${number}`, state: 'open', stateReason: null, body: '', url: `https://github.com/${REPO}/issues/${number}`, updatedAt: ago(0), createdAt: ago(1),
  labels: [{ name: 'bug' }], comments: [], parent: null, ...over,
})
const launch = (threadId: string, number: number, createdAt: string): LaunchRecord =>
  ({ threadId, subjectKey: key(number), kind: 'fix', commandId: null, attempts: 1, branch: null, createdAt, attemptedAt: createdAt, sentAt: createdAt, step: 'thread', errorCode: null, errorText: null, dismissedAt: null }) as LaunchRecord

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  base: string
  ghCalls: string[][]
  seed: (issues: MirrorIssue[]) => Promise<void>
}

async function rig(options: { launches?: LaunchRecord[]; threads?: Array<{ threadId: string; settledAt: string | null }>; merged?: MergedPr[]; gh?: boolean; absentLabels?: string[] } = {}): Promise<Rig> {
  const shared = createMemoryStateStore()
  const state = createMemoryStateStore()
  const github = createHubGithub({ store: state, repos: [REPO] })
  const real = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const link = { ...real, list: async () => (options.threads ?? []) as never } as typeof real
  const writes = createRowWrites({ store: shared, now: () => NOW, warn: () => undefined, host: 'hub-test' })
  const ledger: LedgerSnapshot = { launches: options.launches ?? [], adopted: {}, snoozes: [], automation: [] }
  const ghCalls: string[][] = []
  const absent = new Set(options.absentLabels ?? [])
  const gh = {
    run: async (args: readonly string[]) => {
      ghCalls.push([...args])
      const read = /^repos\/[^/]+\/[^/]+\/labels\/(.+)$/.exec(args[1] ?? '')
      if (args[0] === 'api' && args.length === 2 && read !== null && absent.has(decodeURIComponent(read[1]!))) throw new Error('gh: Not Found (HTTP 404)')
      return { stdout: '', stderr: '', code: 0 }
    },
  }
  const app = createHubApp({
    token: TOKEN, version: '1', github, link, allowCommands: true,
    rows: { now: () => NOW, projects: () => [], writes, ledger: () => ledger },
    settings: { readPrefs: () => readSharedPrefs(shared), host: 'venus' },
    bugs: { mergedPrs: async () => options.merged ?? [], ...(options.gh === false ? {} : { gh: gh as never }) },
  })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  const mirror = createStateStoreMirrorStore({ store: state })
  return { base, ghCalls, seed: async (issues) => mirror.saveIssues(REPO, issues, issues.map((i) => i.number), []) }
}

const get = (r: Rig, repo = REPO): Promise<Response> => fetch(`${r.base}/api/bugs?repo=${encodeURIComponent(repo)}`, { headers: auth })
const retier = (r: Rig, body: unknown): Promise<Response> => fetch(`${r.base}/api/bugs:retier`, { method: 'POST', headers: auth, body: JSON.stringify(body) })

/** #10 broken, 8 days old (past budget); #11 stops-all, new; #12 broken, 2 days old (folds); #13 closed as completed yesterday; #14 not a bug. */
const seeded = [
  issue(10, { createdAt: ago(8) }),
  issue(11, { createdAt: ago(0), labels: [{ name: 'bug' }, { name: 'tier:stops-all' }] }),
  issue(12, { createdAt: ago(2) }),
  issue(13, { createdAt: ago(3), state: 'closed', stateReason: 'completed', closedAt: ago(1) } as Partial<MirrorIssue>),
  issue(14, { createdAt: ago(20), labels: [{ name: 'story' }] }),
]

describe('GET /api/bugs?repo=', () => {
  it('answers the listed bugs, the folded count, and the week\'s found and fixed counts', async () => {
    const r = await rig()
    await r.seed(seeded)
    const res = await get(r)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { listed: Array<{ key: string; tier: string; tierSet: boolean; fixState: string }>; hidden: number; found: number; fixed: number }
    expect(Object.keys(body).sort()).toEqual(['fixed', 'found', 'hidden', 'listed'])
    expect(body.listed.map((b) => [b.key, b.tier, b.tierSet, b.fixState])).toEqual([[key(11), 'stops-all', true, 'no fix yet'], [key(10), 'broken', false, 'no fix yet']])
    expect(body.hidden).toBe(1)
    expect(body.found).toBe(3)
    expect(body.fixed).toBe(1)
  })

  it('counts a Fix thread that settled with no merged PR naming the issue as 1 failed fix, and one with a merged PR as 0', async () => {
    const launches = [launch('t-fail', 12, ago(1)), launch('t-merged', 10, ago(2))]
    const threads = [{ threadId: 't-fail', settledAt: ago(1) }, { threadId: 't-merged', settledAt: ago(2) }]
    const merged: MergedPr[] = [{ closes: [key(10)], mergedAt: ago(1.5) }]
    const r = await rig({ launches, threads, merged })
    await r.seed(seeded)
    const body = (await (await get(r)).json()) as { listed: Array<{ key: string; failedFixes: number; fixState: string }>; hidden: number }
    const byKey = Object.fromEntries(body.listed.map((b) => [b.key, b]))
    expect(byKey[key(12)]).toMatchObject({ failedFixes: 1, fixState: 'fix failed ×1' })
    expect(byKey[key(10)]).toMatchObject({ failedFixes: 0 })
    expect(body.hidden).toBe(0)
  })

  it('answers 400 for a missing repo and 404 for a repo the hub does not serve', async () => {
    const r = await rig()
    expect((await fetch(`${r.base}/api/bugs`, { headers: auth })).status).toBe(400)
    expect((await get(r, 'acme/other')).status).toBe(404)
  })
})

describe('POST /api/bugs:retier', () => {
  it('adds the new tier label and removes the other tier labels over the gh runner', async () => {
    const r = await rig()
    await r.seed([issue(10, { labels: [{ name: 'bug' }, { name: 'tier:broken' }, { name: 'tier:rough' }] })])
    const res = await retier(r, { story: `${REPO}#10`, tier: 'stops-all' })
    expect(res.status).toBe(200)
    expect(r.ghCalls).toEqual([
      ['api', `repos/${REPO}/labels/tier%3Astops-all`],
      ['issue', 'edit', '10', '--repo', REPO, '--add-label', 'tier:stops-all', '--remove-label', 'tier:broken', '--remove-label', 'tier:rough'],
    ])
    expect(await res.json()).toMatchObject({ story: `${REPO}#10`, tier: 'stops-all', added: ['tier:stops-all'], removed: ['tier:broken', 'tier:rough'] })
  })

  it('creates the tier label with the list colour and description first when the repo lacks it, then adds it (#136)', async () => {
    const r = await rig({ absentLabels: ['tier:stops-all'] })
    await r.seed([issue(10, { labels: [{ name: 'bug' }] })])
    expect((await retier(r, { story: `${REPO}#10`, tier: 'stops-all' })).status).toBe(200)
    const entry = labelNamed('tier:stops-all')!
    expect(r.ghCalls).toEqual([
      ['api', `repos/${REPO}/labels/tier%3Astops-all`],
      ['api', `repos/${REPO}/labels`, '-X', 'POST', '-f', 'name=tier:stops-all', '-f', `color=${entry.color}`, '-f', `description=${entry.description}`],
      ['issue', 'edit', '10', '--repo', REPO, '--add-label', 'tier:stops-all'],
    ])
  })

  it('runs no gh command when the issue already carries only the new tier', async () => {
    const r = await rig()
    await r.seed([issue(10, { labels: [{ name: 'bug' }, { name: 'tier:broken' }] })])
    expect((await retier(r, { story: `${REPO}#10`, tier: 'broken' })).status).toBe(200)
    expect(r.ghCalls).toEqual([])
  })

  it('answers 400 for an unknown tier, 404 for an issue the mirror lacks, 422 for an issue that is not a bug, and 503 with no gh runner', async () => {
    const r = await rig()
    await r.seed([issue(10), issue(14, { labels: [{ name: 'story' }] })])
    expect((await retier(r, { story: `${REPO}#10`, tier: 'urgent' })).status).toBe(400)
    expect((await retier(r, { story: `${REPO}#99`, tier: 'rough' })).status).toBe(404)
    expect((await retier(r, { story: `${REPO}#14`, tier: 'rough' })).status).toBe(422)
    expect(r.ghCalls).toEqual([])
    const bare = await rig({ gh: false })
    await bare.seed([issue(10)])
    expect((await retier(bare, { story: `${REPO}#10`, tier: 'rough' })).status).toBe(503)
  })
})

describe('ghMergedPrs', () => {
  it('reads the repo\'s merged PRs and their closing references through one gh call', async () => {
    const calls: string[][] = []
    const gh = { run: async (args: readonly string[]) => { calls.push([...args]); return { stdout: JSON.stringify([{ mergedAt: ago(1), closingIssuesReferences: [{ number: 10, repository: { name: 'app', owner: { login: 'acme' } } }, { number: 7, repository: { name: 'lib', owner: { login: 'acme' } } }] }, { mergedAt: ago(2), closingIssuesReferences: [] }]), stderr: '', code: 0 } } }
    const prs = await ghMergedPrs(gh as never)(REPO)
    expect(calls).toEqual([['pr', 'list', '--repo', REPO, '--state', 'merged', '--limit', '100', '--json', 'mergedAt,closingIssuesReferences']])
    expect(prs).toEqual([{ closes: ['story:acme/app#10', 'story:acme/lib#7'], mergedAt: ago(1) }, { closes: [], mergedAt: ago(2) }])
  })
})
