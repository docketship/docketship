// #2109: the hub's `rows` service serves the picker page's row shape (`PageRow`): the display fields `buildPageRows` adds, the thread-owner overlay,
// `withoutThreadCommands`, the role gate, fix notes and a `project` filter. No test spawns `gh` or reaches the network; every input is injected.
import type { Server } from 'node:http'
import type { ThreadSchema } from '@docketship/contracts'
import type { z } from 'zod'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore, type RowsOptions } from '../../../packages/hub/src/index.ts'
import { threadFactsOf } from '../../../packages/hub/src/rows-service.ts'
import { epicPrefixesOf, machineLabelOf, trackedProjectsOf } from '../../../packages/hub/src/serve-live.ts'
import { deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, type LedgerSnapshot } from '../../../src/core/model.js'
import { decorateQueuedRows } from '../../../src/launch/start-queue.js'
import { graphFromMirror, workFromMirror } from '../../../src/github-mirror/adapters/picker.js'
import { createGithubSource } from '../../../packages/hub/src/github-read/github-source.js'
import { createPageDetails } from '../../../packages/hub/src/rows/page-row-details.js'
import { pageRowsPayload, type PageRowsSource } from '../../helpers/page-rows-source.js'
import { gateRows } from '../../../packages/hub/src/rows/role-gated-rows.js'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorMeta, MirrorPr } from '../../../src/github-mirror/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { fixNoteText } from '../../../packages/contracts/src/index.ts'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const NOW = new Date('2026-11-05T12:00:00.000Z')
const auth = { Authorization: `Bearer ${TOKEN}` }
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
const iso = (text: string): string => new Date(text).toISOString()
const b64 = (text: string): string => Buffer.from(text).toString('base64url')

const issue = (number: number, title: string, labels: string[]): MirrorIssue => ({
  number,
  title,
  state: 'open',
  stateReason: null,
  body: `A paragraph about story ${number}.\n\n## Done when\n- [ ] it works (${number})\n`,
  url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: labels.map((name) => ({ name, color: '0e8a16' })),
  comments: [],
})
const ISSUES = [issue(7, 'Hub serves rows', ['story', 'approved']), issue(8, 'Another story', ['story', 'approved']), issue(9, 'Hub epic', ['epic'])]
const pr = (checks: 'success' | 'failure' | 'pending', number = 40): MirrorPr => ({ number, title: 'feat: hub rows', state: 'open', draft: false, baseRef: 'develop', headRef: `story/9-other-${number}`, headSha: 'a'.repeat(40), updatedAt: '2026-11-04T09:00:00Z', labels: [], checks, ext: { url: `https://github.com/${REPO}/pull/${number}`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: [], filesTruncated: false, author: 'dana-dev', authorIsBot: false } })

const STORY_8 = `story:${REPO}#8`
const STORY_7 = `story:${REPO}#7`
const PR_40 = `pr:${REPO}#40`
const THREAD_ID = `dk.${b64(STORY_8)}.0001`
type AgentThread = z.infer<typeof ThreadSchema>
const agentThread: AgentThread = {
  threadId: THREAD_ID,
  title: 'Work story 8',
  projectId: 'p1',
  createdAt: iso('2026-11-05T11:00:00Z'),
  updatedAt: iso('2026-11-05T11:55:00Z'),
  settledAt: null,
  archivedAt: null,
  deletedAt: null,
  branch: 'story/8-another',
  worktreePath: '/tmp/wt',
  parentThreadId: null,
  runs: [{ status: 'running', ordinal: 1, requestedAt: iso('2026-11-05T11:00:30Z'), runId: 'run-1' }],
  messages: [
    { id: 'm2', role: 'assistant', createdAt: iso('2026-11-05T11:50:00Z'), text: 'GOAL: build it', streaming: false, createdBy: null },
    { id: 'm1', role: 'user', createdAt: iso('2026-11-05T11:00:10Z'), text: 'Work story 8', streaming: false, createdBy: null },
  ],
  openUserInput: null,
  subagents: [],
  scheduledTasks: [],
  modelSelection: null,
}

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

interface HubSetup {
  rows?: RowsOptions
  staleMachine?: boolean
  checks?: 'success' | 'failure'
  /** Another red PR (#41), for a test that needs a fix note and a gated button at once. */
  redPr?: boolean
  /** Extra issues beside ISSUES (docketship#3795). */
  extraIssues?: MirrorIssue[]
  /** Extra PRs beside the default one. */
  extraPrs?: MirrorPr[]
}

const hub = async (setup: HubSetup = {}): Promise<string> => {
  const state = createMemoryStateStore()
  const mirrorStore = createStateStoreMirrorStore({ store: state })
  const prs = [pr(setup.checks ?? 'success'), ...(setup.redPr === true ? [pr('failure', 41)] : []), ...(setup.extraPrs ?? [])]
  const issues = [...ISSUES, ...(setup.extraIssues ?? [])]
  await mirrorStore.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  await mirrorStore.savePrs(REPO, prs, prs.map((p) => p.number), [])
  await mirrorStore.saveMeta(REPO, META)
  const github = createHubGithub({ store: state, repos: [REPO] })
  const threadStore = createMemoryThreadStore()
  await threadStore.replace('beta', { bootId: 'b1', lastSeq: 1, stale: setup.staleMachine === true, threads: [agentThread] })
  const link = createAgentLink({ store: threadStore, timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const app = createHubApp({ token: TOKEN, version: '1', github, link, rows: { now: () => NOW, ...setup.rows } })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return base
}

interface Page {
  total: number
  limit: number
  skip: number
  data: PageRow[]
}
const pageOf = async (base: string, query = ''): Promise<Page> => {
  const res = await fetch(`${base}/api/rows${query}`, { headers: auth })
  expect(res.status).toBe(200)
  return (await res.json()) as Page
}
const rowOf = async (base: string, key: string): Promise<PageRow> => {
  const row = (await pageOf(base, '?$limit=100')).data.find((candidate) => candidate.key === key)
  expect(row, key).toBeDefined()
  return row as PageRow
}
const opsOf = (row: PageRow): string[] => row.presentation.actions.map((action) => action.op)

describe('hub page rows (#2109)', () => {
  it('serves the display fields of a story row and a PR row', async () => {
    const base = await hub({ rows: { projects: () => [{ dir: '/work/app/', repo: REPO }] } })
    const story = await rowOf(base, STORY_8)
    expect(story).toMatchObject({
      project: '/work/app',
      number: 8,
      filedAt: '2026-11-01T08:00:00Z',
      labelColors: { story: '0e8a16', approved: '0e8a16' },
      about: 'A paragraph about story 8.',
      threadMachine: 'beta',
      threadStartedAt: agentThread.createdAt,
      lagging: false,
      closes: [],
    })
    expect([...story.labels].sort()).toEqual(['approved', 'story'])
    const pull = await rowOf(base, PR_40)
    expect(pull).toMatchObject({ number: 40, headSha: 'a'.repeat(40), project: '/work/app', labels: [] })
  })

  it('serves refs on a PR row whose body says "refs #N" and whose closes is empty (docketship#53)', async () => {
    const base = await hub({ extraPrs: [{ ...pr('success', 42), ext: { ...pr('success', 42).ext, body: 'refs #8\n\nA PR for story 8.' } }] })
    const refing = await rowOf(base, `pr:${REPO}#42`)
    expect(refing.closes).toEqual([])
    expect(refing.refs).toEqual([`${REPO}#8`])
    expect((await rowOf(base, PR_40)).refs).toBeUndefined()
  })

  it('moves a row another person has a thread on to waiting for the viewer', async () => {
    const records = (subject: string) => (subject === STORY_7 ? [{ login: 'dana-dev', threadId: 'thread-9', subject }] : [])
    const base = await hub({ rows: { viewer: () => ({ login: 'example-owner', role: 'maintainer' }), threadRecordsFor: records } })
    const owned = await rowOf(base, STORY_7)
    expect(owned.presentation.section).toBe('waiting')
    expect(owned.presentation.label).toBe("dana-dev's thread is on this")
    expect(owned.presentation.primary).toBeUndefined()
    expect((await rowOf(base, STORY_8)).presentation.label).not.toContain('thread is on this')
  })

  it('lists no Reply, Settle or Stop on a row whose thread sits on a machine that is not connected', async () => {
    const fresh = await rowOf(await hub(), STORY_8)
    expect(opsOf(fresh).some((op) => ['reply', 'settle', 'stop'].includes(op))).toBe(true)
    const stale = await rowOf(await hub({ staleMachine: true }), STORY_8)
    expect(opsOf(stale).filter((op) => ['reply', 'settle', 'stop'].includes(op))).toEqual([])
  })

  it('disables the actions the viewer role does not reach, with the gate reason', async () => {
    const roleGate = { cachedRefusal: (op: string) => (op === 'mark-reviewed' ? 'Mark reviewed needs the maintainer role; dana is a guest.' : null) }
    const plain = await rowOf(await hub(), PR_40)
    expect(opsOf(plain)).toContain('mark-reviewed')
    expect(plain.presentation.actions.find((action) => action.op === 'mark-reviewed')?.disabled).toBeUndefined()
    const gated = await rowOf(await hub({ rows: { roleGate } }), PR_40)
    expect(gated.presentation.actions.find((action) => action.op === 'mark-reviewed')?.disabled).toBe('Mark reviewed needs the maintainer role; dana is a guest.')
  })

  it('carries the fix note of a red PR row and none on a row that is not red', async () => {
    const base = await hub({ checks: 'failure', rows: { fixNotes: () => new Map([[PR_40, 'bridge full 3 of 3']]) } })
    expect(fixNoteText((await rowOf(base, PR_40)).fixNote ?? '')).toBe('bridge full 3 of 3')
    expect((await rowOf(base, STORY_8)).fixNote).toBeNull()
  })

  // A red PR whose Fix thread ended waiting on James still has a red fact (failing checks), so it stays a Fix row; the label says the Fix is waiting.
  // A PR that is green and held only by the merge policy reads needs-review (Review / Merge hold) without any Fix note.
  it('presents a green PR held by the merge policy as a Review row in needs-you', async () => {
    const held = await rowOf(await hub({ checks: 'success' }), PR_40)
    expect(held.presentation).toMatchObject({ section: 'needs-you', primary: 'review' })
    expect(held.presentation.label).toMatch(/^Review: /)
  })

  it('labels a red PR whose Fix ended waiting on James with the wait, and keeps Fix as its action', async () => {
    const note = 'Fix ended WAITING ON james: press Merge on PR #40 (merge hold: touches infra/**)'
    const red = await rowOf(await hub({ checks: 'failure', rows: { fixNotes: () => new Map([[PR_40, note]]) } }), PR_40)
    expect(red.presentation).toMatchObject({ section: 'needs-you', primary: 'fix' })
    expect(red.presentation.label).toBe('Red, Fix waits on James: checks failing')
    expect(fixNoteText(red.fixNote ?? '')).toBe(note)
  })

  // docketship#3214: another PR must merge first, so the row leaves needs-you and says what it waits on.
  it('presents a red PR whose Fix ended WAITING ON merge, or that is stacked, as waiting, labeled with what it waits on', async () => {
    const merge = await rowOf(await hub({ checks: 'failure', rows: { fixNotes: () => new Map([[PR_40, 'Fix ended WAITING ON merge: PR #1864 first']]) } }), PR_40)
    expect(merge.presentation).toMatchObject({ section: 'waiting', label: 'Red, waits on PR #1864 to merge: checks failing' })
    expect(merge.presentation.decision).toBeUndefined()
    const stacked = await rowOf(await hub({ checks: 'failure', rows: { fixNotes: () => new Map([[PR_40, 'stacked on an open PR']]) } }), PR_40)
    expect(stacked.presentation.section).toBe('waiting')
    expect(stacked.presentation.label).toMatch(/^Red, waits on .* to merge: checks failing$/)
  })

  // docketship#3217: a Fix that waits only on the bridge's caps starts without James, so the row is waiting; `autostart off for this repo` needs a person and keeps its Fix option.
  it('presents a red PR whose Fix waits only on a bridge cap as waiting, labeled with the wait', async () => {
    const cases: Array<[string, string]> = [
      ['bridge full 3 of 3', 'Red, Fix waits for a free bridge slot (bridge full 3 of 3): checks failing'],
      ['autostart hourly budget spent', 'Red, Fix waits for the hourly autostart budget: checks failing'],
      ['waiting on an overlapping auto-merge', 'Red, Fix waits for an overlapping auto-merge: checks failing'],
    ]
    for (const [note, label] of cases) {
      const red = await rowOf(await hub({ checks: 'failure', rows: { fixNotes: () => new Map([[PR_40, note]]) } }), PR_40)
      expect(red.presentation).toMatchObject({ section: 'waiting', label })
      expect(red.presentation.decision).toBeUndefined()
    }
    const off = await rowOf(await hub({ checks: 'failure', rows: { fixNotes: () => new Map([[PR_40, 'autostart off for this repo']]) } }), PR_40)
    expect(off.presentation).toMatchObject({ section: 'needs-you', primary: 'fix' })
    expect(off.presentation.decision?.options.map((o) => o.op)).toContain('fix')
  })

  it('gives a needs-you red PR card the question for its fix note, with at least one option', async () => {
    const notes: Array<[string, string]> = [['story #7 held', "Story #7 is held, so this PR's Fix waits"], ['3 Fix launches spent', 'Fix ran 3 times, and the PR is still red: checks failing. Run a Fix by hand, or close the PR?'], ['Fix thread failed: boom', 'Fix could not start: the Fix thread failed to launch for a reason the hub does not know'], ['autostart off for this repo', 'Red: checks failing. Fix again?']]
    for (const [note, question] of notes) {
      const red = await rowOf(await hub({ checks: 'failure', rows: { fixNotes: () => new Map([[PR_40, note]]) } }), PR_40)
      expect(red.presentation.section).toBe('needs-you')
      expect(red.presentation.decision?.question).toBe(question)
      expect(red.presentation.decision?.options.length).toBeGreaterThan(0)
    }
  })

  it('keeps the Red label on a red PR whose Fix failed in any other way', async () => {
    for (const note of ['Fix settled with no push', 'Fix asked: which branch?', 'Fix ended WAITING ON checks: 1 pending', 'Fix thread failed: boom']) {
      const red = await rowOf(await hub({ checks: 'failure', rows: { fixNotes: () => new Map([[PR_40, note]]) } }), PR_40)
      expect(red.presentation).toMatchObject({ section: 'needs-you', primary: 'fix', label: 'Red: checks failing' })
    }
  })

  it('filters by project path, ignoring trailing slashes', async () => {
    const base = await hub({ rows: { projects: () => [{ dir: '/work/app', repo: REPO }] } })
    const all = await pageOf(base, '?$limit=100')
    expect(all.total).toBeGreaterThan(0)
    const hit = await pageOf(base, `?project=${encodeURIComponent('/work/app/')}&$limit=100`)
    expect(hit.total).toBe(all.total)
    expect(hit.data.every((row) => row.project === '/work/app')).toBe(true)
    expect((await pageOf(base, `?project=${encodeURIComponent('/work/other')}`)).total).toBe(0)
  })

  it('names an epic by the prefix the develop commit commits, and by its title when none is known', async () => {
    const epic = `epic:${REPO}#9`
    const known = await rowOf(await hub({ rows: { epicPrefixes: (repo) => (repo === REPO ? new Map([[9, 'WID']]) : undefined) } }), epic)
    expect(known).toMatchObject({ ladderId: 'WID', epicCode: 'WID' })
    const unknown = await rowOf(await hub(), epic)
    expect(unknown.epicCode).not.toBe('WID')
  })

  it('lists the tracked projects of a registry as checkout path and repo', () => {
    const projects = trackedProjectsOf(() => [
      { name: 'app', dir: '/Users/x/Sites/app', tracker: 'github acme/app' },
      { name: 'notes', dir: '/Users/x/Sites/notes' },
    ])
    expect(projects()).toEqual([{ dir: '/Users/x/Sites/app', repo: 'acme/app' }])
  })

  it('shows the machine by the label the hub config gives it, and by its id when none is given', async () => {
    const labelled = await rowOf(await hub({ rows: { machineLabel: machineLabelOf('Alpha', 'beta') } }), STORY_8)
    expect(labelled.threadMachine).toBe('Alpha')
    expect(machineLabelOf('Alpha', 'beta')('other')).toBe('other')
    expect(machineLabelOf(undefined, 'beta')('beta')).toBe('beta')
    expect((await rowOf(await hub(), STORY_8)).threadMachine).toBe('beta')
  })

  it('moves the rows when the projects, the fix notes or the viewer change between two requests', async () => {
    let dir = '/work/one'
    let notes = new Map<string, string>([[PR_40, 'first note']])
    let viewer: { login: string; role: 'maintainer' | 'member' } = { login: 'example-owner', role: 'maintainer' }
    const base = await hub({ checks: 'failure', rows: { projects: () => [{ dir, repo: REPO }], fixNotes: () => notes, viewer: () => viewer } })
    const first = await rowOf(base, PR_40)
    expect([first.project, first.fixNote, first.presentation.section]).toEqual(['/work/one', 'first note', 'waiting'])
    dir = '/work/two'
    expect((await rowOf(base, PR_40)).project).toBe('/work/two')
    notes = new Map([[PR_40, 'second note']])
    expect(fixNoteText((await rowOf(base, PR_40)).fixNote ?? '')).toBe('second note')
    viewer = { login: 'dana-dev', role: 'member' }
    expect((await rowOf(base, PR_40)).presentation.section).toBe('needs-you')
  })

  it('moves the rows when the epic prefixes of a repo change between two requests', async () => {
    let prefix = 'WID'
    const base = await hub({ rows: { epicPrefixes: () => new Map([[9, prefix]]) } })
    expect((await rowOf(base, `epic:${REPO}#9`)).ladderId).toBe('WID')
    prefix = 'NEW'
    expect((await rowOf(base, `epic:${REPO}#9`)).ladderId).toBe('NEW')
  })

  it('names the environment of the newest undismissed launch of a subject', async () => {
    const launch = (threadId: string, createdAt: string, environmentId: string | undefined, dismissedAt: string | null) => ({
      threadId, subjectKey: STORY_7, kind: 'start', commandId: null, attempts: 1, branch: null, createdAt, attemptedAt: createdAt, sentAt: null, step: 'thread', errorCode: null, errorText: null, dismissedAt, ...(environmentId === undefined ? {} : { environmentId }),
    })
    const launches = [launch('t-old', '2026-11-05T09:00:00Z', 'beta', null), launch('t-new', '2026-11-05T10:00:00Z', 'alpha', null), launch('t-dismissed', '2026-11-05T11:00:00Z', 'other', '2026-11-05T11:30:00Z')]
    // The ledger parts the derive reads do not matter here; the launch records only feed `launchEnvironmentId`.
    const ledger = (): LedgerSnapshot => ({ launches: launches as unknown as LedgerSnapshot['launches'], adopted: {}, snoozes: [], automation: [] })
    const base = await hub({ rows: { ledger } })
    expect((await rowOf(base, STORY_7)).launchEnvironmentId).toBe('alpha')
    expect((await rowOf(base, STORY_8)).launchEnvironmentId).toBeNull()
  })

  it('reads epic prefixes through the registry, and warns and falls back when the registry cannot be read', () => {
    const warnings: string[] = []
    expect(epicPrefixesOf(() => [{ name: 'other', dir: '/nonexistent/other', tracker: 'github acme/other' }], (m) => warnings.push(m))(REPO)).toBeUndefined()
    expect(epicPrefixesOf(() => [{ name: 'app', dir: '/nonexistent/app', tracker: 'github acme/app' }], (m) => warnings.push(m))(REPO)).toBeUndefined()
    expect(warnings).toEqual([])
    const failing = epicPrefixesOf(() => { throw new Error('registry.json is not valid') }, (m) => warnings.push(m))
    expect(failing(REPO)).toBeUndefined()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('registry.json is not valid')
  })

  it('serves the rows the bridge builds from the same inputs', async () => {
    const records = (subject: string) => (subject === STORY_7 ? [{ login: 'dana-dev', threadId: 'thread-9', subject }] : [])
    const roleGate = { cachedRefusal: (op: string) => (op === 'mark-reviewed' || op === 'fix' ? `${op} needs the maintainer role` : null) }
    const viewer = { login: 'dana-dev', role: 'guest' as const }
    const projects = [{ dir: '/work/app', repo: REPO }]
    const notes = new Map([[`pr:${REPO}#41`, 'bridge full 3 of 3']])
    const queue = [STORY_7]
    const rows: RowsOptions = { projects: () => projects, roleGate, threadRecordsFor: records, fixNotes: () => notes, viewer: () => viewer, startQueue: () => queue, machineLabel: (id) => id.toUpperCase() }
    const base = await hub({ staleMachine: true, redPr: true, rows })
    const served = (await pageOf(base, '?$limit=100')).data

    // The bridge's side: the same mirror records through the same mappers, the derive, then the feed's order (queue, role gate) and `pageRowsPayload`.
    const prs = [pr('success'), pr('failure', 41)]
    const graph = graphFromMirror(META, ISSUES)
    const work = workFromMirror(META, prs).work
    const github = createGithubSource({ graphs: () => [{ repo: REPO, graph }], prWork: () => [work], now: () => NOW }).snapshot()
    const held = { ...agentThread, machineId: 'beta', stale: true }
    const threads = [threadFactsOf(held)]
    const ledger: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation: [] }
    const derived = deriveRows({ github, t3: { threads, problem: null }, ledger, policy: { repos: {} } }, NOW)
    const waiting = new Set(queue)
    const queued = decorateQueuedRows(derived.rows, { has: (key) => waiting.has(key), keys: () => [...queue], total: queue.length })
    const source: PageRowsSource = {
      rows: () => gateRows(queued, roleGate),
      sources: () => ({ github, t3: { threads, problem: null }, at: NOW }),
      subscribe: () => () => undefined,
      projects: () => projects,
      laggingRepos: () => new Set(),
      githubProblem: () => null,
      tiers: () => ({}),
      threadUrlFor: () => null,
      threadMachineFor: (id) => (id === held.threadId ? 'BETA' : null),
      threadReachable: (id) => id !== held.threadId,
      threadRecordsFor: records,
      fixNotes: () => notes,
      buildError: () => null,
      details: createPageDetails({ graphs: () => [{ repo: REPO, graph }], known: () => undefined }),
    }
    const expected = pageRowsPayload(source, null, () => NOW, viewer).rows
    const byKey = (list: readonly unknown[]): Map<string, unknown> => new Map(list.map((row) => [(row as PageRow).key, JSON.parse(JSON.stringify(row))]))
    expect(served.length).toBe(expected.length)
    // The overlays all bite on this fixture, so equal rows mean the order matches.
    expect(served.find((row) => row.key === STORY_7)?.presentation.label).toBe('Queued (1 running)')
    expect(fixNoteText(served.find((row) => row.key === `pr:${REPO}#41`)?.fixNote ?? '')).toBe('bridge full 3 of 3')
    expect(byKey(served)).toEqual(byKey(expected))
  })

  it('lets one request read every row', async () => {
    const page = await pageOf(await hub(), '?$limit=100000')
    expect(page.limit).toBe(5000)
    expect(page.data.length).toBe(page.total)
  })
})

// docketship#3795: the hub serves a card on needs-you only when it carries a pick or a recommendation and its question still holds.
describe('the hub serves a Needs card only with a recommendation and a live question (#3795)', () => {
  const parked = (number: number, title: string, bullet: string): MirrorIssue => ({ ...issue(number, title, ['story', 'approved', 'needs-decision']), parent: { number: 9, state: 'open', labels: ['epic'] }, body: `About ${title}.\n\n## Parked\n- ${bullet}\n\n## Done when\n- [ ] it works (${number})\n` })
  const AUTOSTART: RowsOptions = { policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart: { max: 2, labels: [] } } } }) }
  const sectionOf = async (base: string, key: string): Promise<PageRow['presentation']> => (await rowOf(base, key)).presentation

  // 2026-11-24: ten idle cards with no recommendation sat hidden for 4 to 60 days. Three were budget grants, where no thread can start, and the three rules that write a recommendation never fired for the rest.
  it('keeps a card with no pick on needs-you in an autostart repo, so the owner sees it while a thread may still write the recommendation', async () => {
    const bare = parked(10, 'Cache choice', 'Which database should the cache use?')
    const stated = parked(11, 'Queue choice', 'Which queue should the worker use? Claude recommends SQS, because the worker already has IAM access to it.')
    const base = await hub({ extraIssues: [bare, stated], rows: AUTOSTART })
    const shown = await sectionOf(base, `story:${REPO}#10`)
    expect(shown.section).toBe('needs-you')
    expect(shown.decision?.question).toMatch(/Which database/)
    const kept = await sectionOf(base, `story:${REPO}#11`)
    expect(kept.section).toBe('needs-you')
    expect(kept.decision?.pick).toBe('answer')
  })

  it('does not serve a card whose question names a PR that reads Red, has its own Needs-you card, or has no open row', async () => {
    const naming = (n: number, ref: string) => parked(n, `Merge call ${n}`, `Should the team merge ${ref} now? Claude recommends yes, because the migration is ready.`)
    const base = await hub({ checks: 'failure', extraIssues: [naming(12, 'PR 40'), naming(13, '#999'), naming(14, 'PR 41'), naming(17, 'PR 42')], extraPrs: [pr('success', 41), pr('pending', 42)], rows: AUTOSTART })
    const red = await sectionOf(base, `story:${REPO}#12`)
    expect(red.section).toBe('waiting')
    expect(red.label).toMatch(/PR #40.*Red/)
    const gone = await sectionOf(base, `story:${REPO}#13`)
    expect(gone.section).toBe('waiting')
    expect(gone.label).toMatch(/#999.*no open row/)
    const dup = await sectionOf(base, `story:${REPO}#14`)
    expect(dup.section).toBe('waiting')
    expect(dup.label).toMatch(/PR #41 already has its own card in Needs you/)
    expect((await sectionOf(base, `pr:${REPO}#41`)).section).toBe('needs-you')
    expect((await sectionOf(base, `story:${REPO}#17`)).section).toBe('needs-you')
  })

  it('keeps a card on needs-you when its question names a merged or red PR it does not ask to merge', async () => {
    const done = parked(15, 'Done after merge', 'Story #15 looks done after PR #999: close it? Claude recommends yes, because the dry run passed.')
    const gate = parked(16, 'Source approval', 'Does the owner approve the source? The check on PR 40 fails until then. Claude recommends yes, because the data matches.')
    const base = await hub({ checks: 'failure', extraIssues: [done, gate], rows: AUTOSTART })
    for (const n of [15, 16]) {
      const shown = await sectionOf(base, `story:${REPO}#${n}`)
      expect(shown.section).toBe('needs-you')
      expect(shown.decision?.question).toBeTruthy()
    }
  })

  // James, 2026-11-24: docketship#3875 (approve three merged code changes) and #4017 (names #3871 as background) vanished from Needs me while the Epics card still read "needs you".
  it('keeps a card on needs-you when its question names a closed story that still has a row', async () => {
    const merged: MirrorIssue = { ...issue(20, 'Merged change', ['story', 'approved']), state: 'closed', stateReason: 'completed' }
    const approval = parked(21, 'Approve merged change', 'Does James approve #20 as the change the real runs required? Claude recommends yes, because the run passed after it.')
    const base = await hub({ extraIssues: [merged, approval], rows: AUTOSTART })
    expect((await rowOf(base, `story:${REPO}#20`)).presentation.section).toBe('done')
    const kept = await sectionOf(base, `story:${REPO}#21`)
    expect(kept.section).toBe('needs-you')
    expect(kept.decision?.pick).toBe('answer')
  })
})
