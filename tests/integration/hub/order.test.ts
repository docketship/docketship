// docketship#2952: the hub's `order` service. `GET /api/order/<repo>` answers James's priority order of a repo's epics and stories, brought in line with the mirror;
// `PUT /api/order/<repo>` stores a new one in the shared prefs key `story-order:<repo>`. A story never ranks above an open story that blocks it (422), and a write that
// carries an old `version` is refused (409). The mirror is the hub's own, seeded in memory. No test touches Redis, `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createRowWrites } from '../../../packages/hub/src/row-writes.ts'
import { readSharedPrefs } from '../../../packages/hub/src/settings-services.ts'
import { OrderService } from '../../../packages/hub/src/order-service.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import { DEFAULT_REPO_POLICY, type PolicySnapshot } from '../../../src/core/model.ts'
import type { AutostartLaunch } from '../../../src/launch/shared-ledger.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import type { StoredAccountUsage } from '../../../src/usage/store.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const REPO = 'acme/app'
const EPIC = `${REPO}#1`
const ref = (n: number): string => `${REPO}#${n}`

const issue = (number: number, over: Partial<MirrorIssue> = {}): MirrorIssue => ({
  number, title: `story ${number}`, state: 'open', stateReason: null, body: '', url: `https://github.com/${REPO}/issues/${number}`, updatedAt: '2026-11-10T00:00:00Z', createdAt: '2026-11-01T00:00:00Z',
  labels: [{ name: 'story' }], comments: [], parent: { number: 1, state: 'open', labels: ['epic'] }, ...over,
})
const epic = (number: number, over: Partial<MirrorIssue> = {}): MirrorIssue => issue(number, { title: `EPIC: epic ${number}`, labels: [{ name: 'epic' }], parent: null, ...over })

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  base: string
  shared: StateStore
  seed: (issues: MirrorIssue[]) => Promise<void>
}

interface RigOptions {
  allowCommands?: boolean
  /** The repo's `autostart` policy (`labels` the story must carry); absent: no policy. */
  autostart?: { max: number; labels: string[] } | null
  /** The shared `autostart:repos` allowlist; absent: unset. */
  list?: string[]
  configMaxThreads?: number
  /** Shared prefs laid over the store's own (a machine's `autostartsPerHour`). */
  prefs?: Record<string, string>
  launches?: AutostartLaunch[]
  /** The machine's load reading (`one` is its 1-minute average); its limit is twice `cores` unless the prefs set `maxLoad`. */
  load?: { one: number; cores: number }
  /** docketship#4934: the stored usage readings of the Claude accounts. */
  usage?: StoredAccountUsage[]
}

const policyOf = (autostart: { max: number; labels: string[] } | null): PolicySnapshot => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart } } })

async function rig(options: RigOptions = {}): Promise<Rig> {
  const shared = createMemoryStateStore()
  const state = createMemoryStateStore()
  const github = createHubGithub({ store: state, repos: [REPO] })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const writes = createRowWrites({ store: shared, now: () => new Date('2026-11-10T12:00:00Z'), warn: () => undefined, host: 'hub-test' })
  const app = createHubApp({
    token: TOKEN, version: '1', github, link, allowCommands: options.allowCommands !== false,
    rows: { now: () => new Date('2026-11-10T12:00:00Z'), projects: () => [], writes, ...(options.autostart === undefined ? {} : { policy: () => policyOf(options.autostart ?? null) }), ...(options.list === undefined ? {} : { autostartRepos: () => options.list ?? null }) },
    settings: { readPrefs: async () => ({ ...(await readSharedPrefs(shared)), ...options.prefs }), host: 'venus', ...(options.configMaxThreads === undefined ? {} : { configMaxThreads: options.configMaxThreads }), ...(options.load === undefined ? {} : { load: () => options.load ?? null }), ...(options.usage === undefined ? {} : { usage: () => options.usage ?? [] }), ...(options.launches === undefined ? {} : { autostartLaunches: () => options.launches ?? [] }) },
  })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  const mirror = createStateStoreMirrorStore({ store: state })
  const seed = async (issues: MirrorIssue[]): Promise<void> => mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  return { base, shared, seed }
}

const url = (repo = REPO): string => `/api/order/${encodeURIComponent(repo)}`
const get = (r: Rig, repo?: string): Promise<Response> => fetch(`${r.base}${url(repo)}`, { headers: auth })
const put = (r: Rig, body: unknown, repo?: string): Promise<Response> => fetch(`${r.base}${url(repo)}`, { method: 'PUT', headers: auth, body: JSON.stringify(body) })
const stored = async (r: Rig): Promise<string | undefined> => ((await r.shared.getAllRecords('prefs'))['story-order:acme/app'] as { value: string } | undefined)?.value

/** Stories 2, 3, 4 under epic 1; story 4 is blocked by open story 3; story 5 is closed. */
const seeded = [epic(1), issue(2), issue(3), issue(4, { blockedBy: [{ number: 3, state: 'open' }] }), issue(5, { state: 'closed' })]

describe('GET /api/order/<repo>', () => {
  it('answers the open stories of each epic, oldest number first, at version 0 when nothing is stored', async () => {
    const r = await rig()
    await r.seed(seeded)
    const res = await get(r)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.order).toEqual({ repo: REPO, version: 0, epics: [{ epic: EPIC, stories: [ref(2), ref(3), ref(4)] }] })
    expect(body.epics[EPIC]).toMatchObject({ number: 1, title: 'EPIC: epic 1' })
    expect(body.stories[ref(4)]).toMatchObject({ number: 4, title: 'story 4', blockedBy: [ref(3)] })
    expect(body.cycles).toEqual([])
  })

  it('answers 404 for a repo the hub does not serve', async () => {
    const r = await rig()
    expect((await get(r, 'other/repo')).status).toBe(404)
  })
})

// docketship#3151: a ready story that has not started reads the reason in `note`, from the launch sources (approval policy, autostart list, thread cap, hourly budget).
describe('GET /api/order/<repo>: the note of a ready story', () => {
  const stories = [epic(1), issue(2), issue(3, { labels: [{ name: 'story' }, { name: 'approved' }] })]
  const notes = async (r: Rig): Promise<Record<string, string | null>> => {
    const res = await get(r)
    expect(res.status).toBe(200)
    const body = await res.json()
    return { 2: body.stories[ref(2)].note, 3: body.stories[ref(3)].note }
  }

  it('answers `not approved` for a ready story without the `approved` label when the policy requires it, and null with it', async () => {
    const r = await rig({ autostart: { max: 1, labels: ['approved'] } })
    await r.seed(stories)
    expect(await notes(r)).toEqual({ 2: 'not approved', 3: null })
  })

  it('answers `autostart off` for a repo outside the autostart list, approved or not', async () => {
    const r = await rig({ autostart: { max: 1, labels: ['approved'] }, list: ['other/repo'] })
    await r.seed(stories)
    expect(await notes(r)).toEqual({ 2: 'autostart off', 3: 'autostart off' })
  })

  it('answers `autostart off` for a repo whose policy sets no autostart and which no list names', async () => {
    const r = await rig({ autostart: null })
    await r.seed(stories)
    expect(await notes(r)).toEqual({ 2: 'autostart off', 3: 'autostart off' })
  })

  it('answers `not approved` for a repo on the list whose policy sets no autostart (the listed default needs `approved`)', async () => {
    const r = await rig({ list: [REPO] })
    await r.seed(stories)
    expect(await notes(r)).toEqual({ 2: 'not approved', 3: null })
  })

  it('answers `slots full` for an approved story when the automation cap leaves no slot', async () => {
    // The 2 reserved slots leave the cap at 0 for a machine capped at 2 threads.
    const r = await rig({ autostart: { max: 1, labels: ['approved'] }, configMaxThreads: 2 })
    await r.seed(stories)
    expect(await notes(r)).toEqual({ 2: 'not approved', 3: 'slots full' })
  })

  it('answers `hourly budget spent` for an approved story when the machine has made its hour of launches', async () => {
    const r = await rig({
      autostart: { max: 1, labels: ['approved'] },
      prefs: { 'settings:thread-limits:venus': JSON.stringify({ autostartsPerHour: 1 }) },
      launches: [{ threadId: 't1', subjectKey: 'story:acme/app#9', machine: 'venus', attemptedAt: '2026-11-10T11:30:00Z' }],
    })
    await r.seed(stories)
    expect(await notes(r)).toEqual({ 2: 'not approved', 3: 'hourly budget spent' })
  })

  it('answers `autostart paused` for an approved story while the machine\'s limits hold `autostartPausedAt`', async () => {
    const r = await rig({
      autostart: { max: 1, labels: ['approved'] },
      prefs: { 'settings:thread-limits:venus': JSON.stringify({ autostartPausedAt: '2026-11-10T11:00:00Z' }) },
    })
    await r.seed(stories)
    expect(await notes(r)).toEqual({ 2: 'not approved', 3: 'autostart paused' })
  })

  it('answers `usage hold` for an approved story while every Claude account is at the weekly launch cap (docketship#4934)', async () => {
    const at = Date.parse('2026-11-10T12:00:00Z')
    const reading = (used: number): StoredAccountUsage => ({ key: 'acct', label: 'a', kind: 'claude-subscription', points: [{ at: at - 5 * 60_000, lastAt: at - 5 * 60_000, windows: [{ name: '7d', usedPct: used, resetAt: new Date(at + 3 * 86_400_000).toISOString() }] }] })
    const spent = await rig({ autostart: { max: 1, labels: ['approved'] }, usage: [reading(75)] })
    await spent.seed(stories)
    expect(await notes(spent)).toEqual({ 2: 'not approved', 3: 'usage hold' })
    const room = await rig({ autostart: { max: 1, labels: ['approved'] }, usage: [reading(10)] })
    await room.seed(stories)
    expect(await notes(room)).toEqual({ 2: 'not approved', 3: null })
  })

  it('answers `load hold` for an approved story while the machine\'s load is above its limit, and null at the limit', async () => {
    const hot = await rig({ autostart: { max: 1, labels: ['approved'] }, load: { one: 9, cores: 4 } })
    await hot.seed(stories)
    expect(await notes(hot)).toEqual({ 2: 'not approved', 3: 'load hold' })
    const edge = await rig({ autostart: { max: 1, labels: ['approved'] }, load: { one: 8, cores: 4 } })
    await edge.seed(stories)
    expect(await notes(edge)).toEqual({ 2: 'not approved', 3: null })
  })

  it('answers `autostart paused` before `load hold` when both hold, and before `slots full` and a spent budget', async () => {
    const r = await rig({
      autostart: { max: 1, labels: ['approved'] },
      prefs: { 'settings:thread-limits:venus': JSON.stringify({ autostartPausedAt: '2026-11-10T11:00:00Z', autostartsPerHour: 1 }) },
      load: { one: 9, cores: 4 },
      launches: [{ threadId: 't1', subjectKey: 'story:acme/app#9', machine: 'venus', attemptedAt: '2026-11-10T11:30:00Z' }],
    })
    await r.seed(stories)
    expect(await notes(r)).toEqual({ 2: 'not approved', 3: 'autostart paused' })
  })

  it('answers `autostart off` for an unlisted repo even while autostart is paused', async () => {
    const r = await rig({
      autostart: { max: 1, labels: ['approved'] },
      list: ['other/repo'],
      prefs: { 'settings:thread-limits:venus': JSON.stringify({ autostartPausedAt: '2026-11-10T11:00:00Z' }) },
    })
    await r.seed(stories)
    expect(await notes(r)).toEqual({ 2: 'autostart off', 3: 'autostart off' })
  })

  it('counts only the last hour: a launch from two hours ago leaves budget', async () => {
    const r = await rig({
      autostart: { max: 1, labels: ['approved'] },
      prefs: { 'settings:thread-limits:venus': JSON.stringify({ autostartsPerHour: 1 }) },
      launches: [{ threadId: 't1', subjectKey: 'story:acme/app#9', machine: 'venus', attemptedAt: '2026-11-10T09:30:00Z' }],
    })
    await r.seed(stories)
    expect(await notes(r)).toEqual({ 2: 'not approved', 3: null })
  })

  it('answers a null note for a blocked story from the launch sources, and keeps its blocker note', async () => {
    const r = await rig({ autostart: { max: 1, labels: ['approved'] } })
    await r.seed(seeded)
    const body = await (await get(r)).json()
    expect(body.stories[ref(4)].note).toBe(`after #3`)
  })

  it('answers a null note for every story when the hub has no policy configured', async () => {
    const r = await rig()
    await r.seed(stories)
    expect(await notes(r)).toEqual({ 2: null, 3: null })
  })
})

describe('PUT /api/order/<repo>', () => {
  it('stores a valid order, bumps the version and reads it back', async () => {
    const r = await rig()
    await r.seed(seeded)
    const res = await put(r, { version: 0, epics: [{ epic: EPIC, stories: [ref(3), ref(4), ref(2)] }] })
    expect(res.status).toBe(200)
    expect((await res.json()).order).toEqual({ repo: REPO, version: 1, epics: [{ epic: EPIC, stories: [ref(3), ref(4), ref(2)] }] })
    expect((await (await get(r)).json()).order.epics[0].stories).toEqual([ref(3), ref(4), ref(2)])
    expect(JSON.parse((await stored(r)) as string).version).toBe(1)
  })

  it('answers 422 for a blocked story moved above its blocker, and leaves the order unchanged', async () => {
    const r = await rig()
    await r.seed(seeded)
    const res = await put(r, { version: 0, epics: [{ epic: EPIC, stories: [ref(4), ref(2), ref(3)] }] })
    expect(res.status).toBe(422)
    expect(JSON.stringify(await res.json())).toContain(ref(3))
    expect(await stored(r)).toBeUndefined()
    expect((await (await get(r)).json()).order).toEqual({ repo: REPO, version: 0, epics: [{ epic: EPIC, stories: [ref(2), ref(3), ref(4)] }] })
  })

  it('answers 409 for a stale version, so a drag from an old page loses no story', async () => {
    const r = await rig()
    await r.seed(seeded)
    expect((await put(r, { version: 0, epics: [{ epic: EPIC, stories: [ref(3), ref(4), ref(2)] }] })).status).toBe(200)
    const stale = await put(r, { version: 0, epics: [{ epic: EPIC, stories: [ref(2), ref(3), ref(4)] }] })
    expect(stale.status).toBe(409)
    expect(JSON.parse((await stored(r)) as string).epics[0].stories).toEqual([ref(3), ref(4), ref(2)])
  })

  it('places no limit for a blocker in another repo, or a blocker that closed', async () => {
    const r = await rig()
    await r.seed([epic(1), issue(2, { blockedBy: [{ number: 9, state: 'open', repo: 'other/repo' }] }), issue(3, { blockedBy: [{ number: 5, state: 'closed' }] }), issue(5, { state: 'closed' })])
    const res = await put(r, { version: 0, epics: [{ epic: EPIC, stories: [ref(3), ref(2)] }] })
    expect(res.status).toBe(200)
  })

  it('places no limit on stories in a blocker cycle, and lists the cycle', async () => {
    const r = await rig()
    await r.seed([epic(1), issue(2, { blockedBy: [{ number: 3, state: 'open' }] }), issue(3, { blockedBy: [{ number: 2, state: 'open' }] })])
    expect((await (await get(r)).json()).cycles).toEqual([[ref(2), ref(3)]])
    expect((await put(r, { version: 0, epics: [{ epic: EPIC, stories: [ref(3), ref(2)] }] })).status).toBe(200)
  })

  it('drops a closed story from the order and keeps the others in their order', async () => {
    const r = await rig()
    await r.seed(seeded)
    expect((await put(r, { version: 0, epics: [{ epic: EPIC, stories: [ref(3), ref(2), ref(4)] }] })).status).toBe(200)
    await r.seed([epic(1), issue(2), issue(3, { state: 'closed' }), issue(4, { blockedBy: [{ number: 3, state: 'closed' }] })])
    expect((await (await get(r)).json()).order.epics).toEqual([{ epic: EPIC, stories: [ref(2), ref(4)] }])
  })

  it('answers 400 for a body that is not an order, and 404 for a repo the hub does not serve', async () => {
    const r = await rig()
    await r.seed(seeded)
    expect((await put(r, { epics: 'x' })).status).toBe(400)
    expect((await put(r, { version: 0, epics: [] }, 'other/repo')).status).toBe(404)
  })

  it('is a command write: a hub without allow-commands answers 403', async () => {
    const r = await rig({ allowCommands: false })
    await r.seed(seeded)
    expect((await put(r, { version: 0, epics: [{ epic: EPIC, stories: [ref(3), ref(4), ref(2)] }] })).status).toBe(403)
  })
})

// docketship#2957: the home draws each epic as a band, so the order answer also carries the epic's phase, its closed stories and each story's state.
describe('GET /api/order/<repo> band data', () => {
  it('answers the epic phase from its phase label, its closed stories, and each open story\'s state (done is closed, ready is the rest)', async () => {
    const r = await rig()
    await r.seed([epic(1, { labels: [{ name: 'epic' }, { name: 'phase:explore' }] }), issue(2), issue(3), issue(5, { state: 'closed', stateReason: 'completed' }), issue(6, { state: 'closed', stateReason: 'not_planned' })])
    const body = await (await get(r)).json()
    expect(body.epics[EPIC].phase).toBe('explore')
    expect(body.epics[EPIC].closed).toEqual([{ number: 5, title: 'story 5', url: `https://github.com/${REPO}/issues/5` }])
    expect(body.stories[ref(2)].state).toBe('ready')
  })

  it('answers a null phase for an epic with no phase label', async () => {
    const r = await rig()
    await r.seed(seeded)
    expect((await (await get(r)).json()).epics[EPIC].phase).toBeNull()
  })

  it('marks a story running when a row holds a thread slot for it and needs-you when its row is in needs-you', async () => {
    const issues = [epic(1), issue(2), issue(3), issue(4)]
    const row = (n: number, state: unknown, section: string): unknown => ({ key: `story:${REPO}#${n}`, kind: 'story', state, presentation: { section } })
    const busy = { kind: 'busy', work: { kind: 'working', thread: { threadId: 't1' }, lastActivityAt: '' } }
    const idle = { kind: 'idle' }
    const service = new OrderService({ read: async () => ({}), write: undefined, issues: async () => issues, repos: () => [REPO], rows: async () => [row(2, busy, 'running'), row(3, idle, 'needs-you')] as never })
    const view = await service.get(encodeURIComponent(REPO))
    expect(Object.fromEntries(Object.entries(view.stories).map(([k, s]) => [k, s.state]))).toEqual({ [ref(2)]: 'running', [ref(3)]: 'needs-you', [ref(4)]: 'ready' })
  })
})

// docketship#3142: the state of a story that is neither running nor waiting on James comes from its row's facts, and a blocked or held story carries the note that names its blocker.
describe('GET /api/order/<repo> and the Needs me list agree', () => {
  // James, 2026-11-24: the Epics card read "needs you" for stories the rows list had moved to waiting.
  it('reads a story as needs-you only while its row is served on needs-you', async () => {
    const r = await rig({ autostart: { max: 2, labels: [] }, list: [REPO] })
    const parked = (number: number, bullet: string): MirrorIssue => issue(number, { labels: [{ name: 'story' }, { name: 'approved' }, { name: 'needs-decision' }], body: `About story ${number}.\n\n## Parked\n- ${bullet}\n\n## Done when\n- [ ] it works (${number})\n` })
    await r.seed([epic(1), parked(2, 'Should the team merge #999 now? Claude recommends yes, because the migration is ready.'), parked(3, 'Which queue should the worker use? Claude recommends SQS, because the worker already has IAM access to it.')])
    const rows = (await (await fetch(`${r.base}/api/rows?$limit=50`, { headers: auth })).json()).data as Array<{ key: string; presentation: { section: string } }>
    const sectionOf = (n: number): string | undefined => rows.find((row) => row.key === `story:${REPO}#${n}`)?.presentation.section
    expect([sectionOf(2), sectionOf(3)]).toEqual(['waiting', 'needs-you'])
    const body = await (await get(r)).json()
    expect([body.stories[ref(2)].state, body.stories[ref(3)].state]).toEqual(['ready', 'needs-you'])
  })
})

describe('GET /api/order/<repo> blocked, in-review and ready stories', () => {
  const row = (n: number, facts: unknown): unknown => ({ key: `story:${REPO}#${n}`, kind: 'story', state: { kind: 'idle', facts }, presentation: { section: 'waiting' } })
  const serve = async (rows: unknown[], issues: MirrorIssue[]) => {
    const prs = [{ number: 2439, title: 'a PR', state: 'open', draft: false, headSha: 'a', headRef: 'b', baseRef: 'develop', updatedAt: '', labels: [], checks: 'pending' }]
    const service = new OrderService({ read: async () => ({}), write: undefined, issues: async () => issues, prs: async () => prs as never, repos: () => [REPO], rows: async () => rows as never })
    return service.get(encodeURIComponent(REPO))
  }

  it('reads each fact kind as its own state and names each kind of blocker', async () => {
    const issues = [epic(1), epic(2005, { parent: null }), issue(2), issue(3), issue(4), issue(5), issue(6), issue(7), issue(8), issue(9)]
    const view = await serve([
      row(2, { kind: 'blocked', refs: [ref(2005)] }),
      row(3, { kind: 'blocked', refs: [ref(2851)] }),
      row(4, { kind: 'blocked', refs: [ref(2439)] }),
      row(5, { kind: 'in-review', prs: [] }),
      row(6, { kind: 'ready' }),
      row(7, { kind: 'deferred', until: '2026-11-13' }),
      row(8, { kind: 'held', why: { code: 'marker', text: 'waiting for the vendor' } }),
    ], issues)
    const at = (n: number) => view.stories[ref(n)]
    expect([2, 3, 4, 5, 6, 7, 8, 9].map((n) => at(n)?.state)).toEqual(['blocked', 'blocked', 'blocked', 'in-review', 'ready', 'blocked', 'blocked', 'ready'])
    expect([2, 3, 4, 5, 6, 7, 8, 9].map((n) => at(n)?.note)).toEqual(['after epic #2005', 'after #2851', 'after PR #2439', null, null, 'held until 2026-11-13', 'held: waiting for the vendor', null])
  })

  it('names the open blockers of a story that has no row yet', async () => {
    const view = await serve([row(9, { kind: 'ready' })], [epic(1), issue(2, { blockedBy: [{ number: 9, state: 'open' }] }), issue(9)])
    expect(view.stories[ref(2)]).toMatchObject({ state: 'blocked', note: 'after #9' })
  })
})


// PR #4123: a repo with more open story PRs than `autostart.pr_backlog_max` starts no story (src/core/pr-backlog.ts). The note names the hold instead of reading next.
describe('GET /api/order/<repo>: a repo held by its PR backlog', () => {
  const issues = [epic(1), issue(2)]
  const serve = (open: number | undefined, prBacklogMax: number | undefined) =>
    new OrderService({
      read: async () => ({}), write: undefined, issues: async () => issues, repos: () => [REPO],
      launch: {
        policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart: { max: 3, labels: [], ...(prBacklogMax === undefined ? {} : { prBacklogMax }) } } } }),
        autostartRepos: () => null, host: 'venus', configMaxThreads: 10, autostartLaunches: undefined, now: () => new Date('2026-11-10T12:00:00Z'),
        ...(open === undefined ? {} : { storyPrs: async () => new Map([[REPO, open]]) }),
      },
    }).get(encodeURIComponent(REPO))

  it('answers `PR backlog 71/60` for a ready story while 71 open story PRs exceed the cap of 60', async () => {
    expect((await serve(71, 60)).stories[ref(2)]?.note).toBe('PR backlog 71/60')
  })

  it('answers no note at the cap, with no cap set, and with no PR count', async () => {
    expect((await serve(60, 60)).stories[ref(2)]?.note).toBeNull()
    expect((await serve(71, undefined)).stories[ref(2)]?.note).toBeNull()
    expect((await serve(undefined, 60)).stories[ref(2)]?.note).toBeNull()
  })
})

// docketship#5027 (reqts/home-hierarchy.md, Closest to done): each open epic at 80% or more of its stories closed, with what each remaining story waits on.
describe('GET /api/order/<repo>: the epics close to done', () => {
  type Sub = NonNullable<MirrorIssue['subIssues']>[number]
  const sub = (number: number, state: 'open' | 'closed'): Sub => ({ number, title: `story ${number}`, state, body: '## Done when\n', labels: ['story'] })
  /** An epic whose sub-issue list holds `closed` closed stories the mirror no longer holds (closed long ago), and the open stories `open`. */
  const epicWith = (number: number, closed: number, open: number[]): MirrorIssue =>
    epic(number, { subIssues: [...Array.from({ length: closed }, (_, i) => sub(number * 100 + i, 'closed')), ...open.map((n) => sub(n, 'open'))] })
  const under = (parent: number, number: number, over: Partial<MirrorIssue> = {}): MirrorIssue => issue(number, { parent: { number: parent, state: 'open', labels: ['epic'] }, ...over })
  const closing = async (r: Rig): Promise<unknown> => {
    const res = await get(r)
    expect(res.status).toBe(200)
    return (await res.json()).closing
  }

  it('lists each epic at 80% or more, fewest stories left first, with the blocker of each remaining story: an open blocker, a hold label, or a question', async () => {
    const r = await rig()
    await r.seed([
      // 16 of 20 closed: exactly 80%.
      epicWith(1, 16, [2, 3, 4, 5]),
      under(1, 2, { blockedBy: [{ number: 41, state: 'open' }, { number: 99, state: 'closed' }] }),
      under(1, 3, { labels: [{ name: 'story' }, { name: 'on-hold' }] }),
      under(1, 4, { labels: [{ name: 'story' }, { name: 'needs-decision' }], body: '## Parked\n\n- Which color should the bar be?\n' }),
      under(1, 5),
      // 19 of 20 closed: one story left, so it leads.
      epicWith(7, 19, [8]),
      under(7, 8, { labels: [{ name: 'story' }, { name: 'on-hold' }] }),
      // 2 of 5 closed: not close to done.
      epicWith(40, 2, [41, 42, 43]),
      under(40, 41), under(40, 42), under(40, 43),
    ])
    expect(await closing(r)).toEqual([
      { epic: ref(7), percent: 95, done: 19, total: 20, stories: [{ story: ref(8), blocker: { kind: 'hold', text: 'held: on-hold label' } }] },
      {
        epic: EPIC, percent: 80, done: 16, total: 20,
        stories: [
          { story: ref(2), blocker: { kind: 'blocker', refs: [ref(41)] } },
          { story: ref(3), blocker: { kind: 'hold', text: 'held: on-hold label' } },
          { story: ref(4), blocker: { kind: 'question', text: expect.stringContaining('Which color should the bar be?') } },
          { story: ref(5), blocker: null },
        ],
      },
    ])
  })

  it('answers an empty list when no epic is at 80%', async () => {
    const r = await rig()
    await r.seed(seeded)
    expect(await closing(r)).toEqual([])
  })

  it('leaves a story closed as not planned out of the count', async () => {
    const r = await rig()
    // The list reads 4 of 5 closed; one of the 4 was dropped, so the epic is at 3 of 4.
    await r.seed([epicWith(1, 4, [2]), under(1, 2), under(1, 100, { state: 'closed', stateReason: 'not_planned' })])
    expect(await closing(r)).toEqual([])
  })

  // docketship#5050: the mirror drops a story closed longer ago than its closed-issue window; the epic's sub-issue list still holds it.
  it('counts a closed story the mirror no longer holds as done, and its done share equals the `closing` percent', async () => {
    const r = await rig()
    const listed: Sub[] = [
      sub(9, 'closed'),
      // Held and closed: the list and the mirror name it once.
      sub(5, 'closed'),
      // Reopened: the mirror's copy is open while the list still reads closed, so the copy decides.
      sub(2, 'closed'),
      sub(10, 'closed'), sub(11, 'closed'), sub(12, 'closed'), sub(13, 'closed'), sub(14, 'closed'), sub(15, 'closed'),
      // `closing` counts no standing issue, and a departed open entry is not done.
      { ...sub(16, 'closed'), labels: ['standing'] },
      sub(18, 'open'),
      // The GraphQL read names the repo on every entry, in GitHub's spelling.
      { ...sub(19, 'closed'), repo: 'Acme/App' },
      // Dropped and closed as not planned, so not done; a completed close reason is done.
      { ...sub(20, 'closed'), stateReason: 'not_planned' },
      { ...sub(21, 'closed'), stateReason: 'completed' },
    ]
    await r.seed([epic(1, { subIssues: listed }), issue(2), issue(5, { state: 'closed', stateReason: 'completed' })])
    const body = await (await get(r)).json()
    const link = (n: number): unknown => ({ number: n, title: `story ${n}`, url: `https://github.com/${REPO}/issues/${n}` })
    expect(body.epics[EPIC].closed).toEqual([5, 9, 10, 11, 12, 13, 14, 15].map(link).concat({ number: 19, title: 'story 19', url: 'https://github.com/Acme/App/issues/19' }, link(21) as never))
  })

  it('draws the same share the `closing` entry reports for an epic with departed stories', async () => {
    const r = await rig()
    await r.seed([epicWith(1, 7, [2]), under(1, 2), under(1, 5, { state: 'closed', stateReason: 'completed' })])
    const body = await (await get(r)).json()
    const done = body.epics[EPIC].closed.length
    const total = done + body.order.epics[0].stories.length
    expect(body.closing).toMatchObject([{ epic: EPIC, done, total, percent: Math.floor((100 * done) / total) }])
    expect(done).toBe(8)
  })

  it('leaves a dropped story closed as not planned out of `closing` and the closed list', async () => {
    const r = await rig()
    // 5 listed closed and 1 open; one of the closed was dropped as not planned, so the epic is at 4 of 5.
    const listed = [...Array.from({ length: 4 }, (_, i) => ({ ...sub(100 + i, 'closed'), stateReason: 'completed' })), { ...sub(104, 'closed'), stateReason: 'not_planned' }, sub(2, 'open')]
    await r.seed([epic(1, { subIssues: listed }), under(1, 2)])
    const body = await (await get(r)).json()
    expect(body.epics[EPIC].closed.map((c: { number: number }) => c.number)).toEqual([100, 101, 102, 103])
    expect(body.closing).toMatchObject([{ epic: EPIC, done: 4, total: 5, percent: 80 }])
  })
})
