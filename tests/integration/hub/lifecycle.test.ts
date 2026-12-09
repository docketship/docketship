// STL-10: `GET /api/rows/{id}/lifecycle` answers a story's lifecycle and `GET /api/lifecycle` the summary over all stories, both from the archive entries the hub's readers return. The readers are stubs that record
// what the routes ask for. The hub clock is fixed.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/index.ts'
import type { ArchivedEntry } from '../../../packages/hub/src/rows/row-log-archive.ts'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
const NOW = '2026-11-19T12:00:00.000Z'
const NINETY_DAYS_BACK = '2026-08-21T12:00:00.000Z'
const THIRTY_DAYS_BACK = '2026-10-20T12:00:00.000Z'
const SUBJECT = 'acme/widgets#30'
const at = (minutes: number): string => new Date(Date.parse('2026-11-19T10:00:00.000Z') + minutes * 60_000).toISOString()

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

interface Snap {
  state: string
  work?: string
  prStatus?: string
}

function line(minutes: number, subject: string, before: Snap | null, after: Snap, cause: unknown[] = [], rowKind: 'story' | 'epic' = 'story'): ArchivedEntry {
  return { at: at(minutes), subject, layer: 'core', kind: 'transition', host: 'alpha', entry: { before, after: { rowKind, ...after }, window: { since: at(minutes - 1), until: at(minutes) }, cause } }
}

/** A story that is approved, builds, opens a PR whose CI fails once, merges and is done. */
const story = (subject: string): ArchivedEntry[] => [
  line(0, subject, null, { state: 'Approve' }),
  line(10, subject, { state: 'Approve' }, { state: 'Ready', work: 'working' }, [{ kind: 'op', ref: 'req-1', at: at(9), detail: 'approve' }]),
  line(60, subject, { state: 'Ready', work: 'working' }, { state: 'InReview', prStatus: 'Checking' }, [{ kind: 'webhook', ref: 'd-1', at: at(59), actor: { login: 'octo', type: 'User' } }]),
  line(70, subject, { state: 'InReview', prStatus: 'Checking' }, { state: 'InReview', prStatus: 'Red' }),
  line(80, subject, { state: 'InReview', prStatus: 'Red' }, { state: 'InReview', prStatus: 'Checking' }),
  line(90, subject, { state: 'InReview', prStatus: 'Checking' }, { state: 'InReview', prStatus: 'Mergeable' }),
  line(100, subject, { state: 'InReview', prStatus: 'Mergeable' }, { state: 'ClosedDone' }, [{ kind: 'op', ref: 'req-2', at: at(99), detail: 'merge' }]),
]

async function setup(lines: readonly ArchivedEntry[]) {
  const pathCalls: Array<{ subject: string; since: string }> = []
  const flowCalls: string[] = []
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    rows: { now: () => new Date(NOW) },
    rowPath: async (subject, since) => { pathCalls.push({ subject, since }); return lines.filter((entry) => entry.subject === subject) },
    rowFlow: async (since) => { flowCalls.push(since); return lines },
  })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return { base, pathCalls, flowCalls }
}

const lifecycleOf = (base: string, key: string, query = '') => fetch(`${base}/api/rows/${encodeURIComponent(key)}/lifecycle${query}`, { headers: auth })
const summaryOf = (base: string, query = '') => fetch(`${base}/api/lifecycle${query}`, { headers: auth })

describe('hub GET /api/rows/{id}/lifecycle', () => {
  it('answers the stages with labels, the moves with verb and actor, and the CI retry of a story', async () => {
    const { base } = await setup(story(SUBJECT))
    const res = await lifecycleOf(base, `story:${SUBJECT}`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ subject: SUBJECT, kind: 'story', current: { stage: 'Done', label: 'queued', status: 'ClosedDone', prStatus: null } })
    expect(body.segments.map((s: { stage: string }) => s.stage)).toEqual(['Shaping', 'Building', 'PR & CI', 'Merge', 'Done'])
    expect(body.segments[1].labels.map((l: { label: string }) => l.label)).toEqual(['working'])
    expect(body.moves.map((m: { verb: string; actor: string }) => [m.verb, m.actor])).toEqual([['approve', 'you'], ['open PR', 'octo'], ['pass checks', 'unknown'], ['merge', 'you']])
    expect(body.loops).toContainEqual({ kind: 'ci-retry', stage: 'PR & CI', count: 1, totalMs: 10 * 60_000 })
    expect(body.flags).toEqual([])
    expect(body.stageMs['PR & CI']).toBe(30 * 60_000)
  })

  it('reads the log subject of the row id and the last 90 days, and names the kind', async () => {
    const { base, pathCalls } = await setup([])
    const bodies = await Promise.all(['story:acme/widgets#30', 'epic:acme/widgets#31', 'pr:acme/widgets#5'].map(async (key) => (await lifecycleOf(base, key)).json()))
    expect(bodies).toMatchObject([{ kind: 'story' }, { kind: 'epic' }, { kind: null }])
    expect(pathCalls).toHaveLength(3)
    expect(pathCalls[0]).toEqual({ subject: SUBJECT, since: NINETY_DAYS_BACK })
  })

  it('answers an empty lifecycle for a subject with no entries', async () => {
    const { base } = await setup([])
    expect(await (await lifecycleOf(base, 'story:acme/widgets#99')).json()).toMatchObject({ subject: 'acme/widgets#99', kind: 'story', current: null, segments: [], moves: [], loops: [], flags: [] })
  })

  it('flags a story stalled past 30 minutes as a dead end, aged to the hub clock', async () => {
    const { base } = await setup([line(0, SUBJECT, null, { state: 'Ready', work: 'stalled' })])
    const body = await (await lifecycleOf(base, `story:${SUBJECT}`)).json()
    // NOW is 12:00; the entry is at 10:00.
    expect(body.flags).toEqual([{ kind: 'dead-end', at: at(0), stage: 'Building', detail: 'stalled', ageMs: 120 * 60_000, limitMs: 30 * 60_000 }])
  })

  it('answers 400 for an id that is no subject key, and for a query it does not take; 401 with no token', async () => {
    const { base } = await setup([])
    expect((await fetch(`${base}/api/rows/not-a-key/lifecycle`, { headers: auth })).status).toBe(400)
    expect((await lifecycleOf(base, `story:${SUBJECT}`, '?bogus=1')).status).toBe(400)
    expect((await fetch(`${base}/api/rows/${encodeURIComponent(`story:${SUBJECT}`)}/lifecycle`)).status).toBe(401)
  })
})

describe('hub GET /api/lifecycle', () => {
  const lines = (): ArchivedEntry[] => [
    ...story('acme/widgets#1'),
    ...story('acme/widgets#2'),
    ...story('other/lib#3'),
    line(0, 'acme/widgets#4', null, { state: 'Ready', work: 'stalled' }),
    line(0, 'acme/widgets#9', null, { state: 'Verify' }, [], 'epic'),
    line(0, 'pr:acme/widgets#5', null, { state: 'Ready' }),
  ]

  it('adds up the moves, the paths, the loops, the stuck story and the board, for stories only', async () => {
    const { base } = await setup(lines())
    const res = await summaryOf(base)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.stories).toBe(4)
    expect(body.stageMoves).toContainEqual({ from: 'Building', to: 'PR & CI', verb: 'open PR', count: 3, stories: 3, medianFromMs: 50 * 60_000 })
    expect(body.topPaths[0]).toMatchObject({ path: ['Shaping', 'Building', 'PR & CI', 'Merge', 'Done'], stories: 3 })
    expect(body.loops).toContainEqual({ kind: 'ci-retry', stories: 3, total: 3 })
    expect(body.stuck).toEqual([{ subject: 'acme/widgets#4', stage: 'Building', label: 'stalled', reason: 'stalled', ageMs: 120 * 60_000, limitMs: 30 * 60_000 }])
    expect(body.board).toContainEqual({ stage: 'Done', label: 'queued', count: 3 })
    expect(body.board).toContainEqual({ stage: 'Building', label: 'stalled', count: 1 })
    expect(body.boardStatuses).toContainEqual({ stage: 'Done', status: 'ClosedDone', count: 3 })
    expect(body.boardStatuses).toContainEqual({ stage: 'Building', status: 'Ready', count: 1 })
    for (const row of body.loops) expect(row.stories).toBeLessThanOrEqual(body.stories)
  })

  it('reads the archive from 30 days before the hub clock unless since is given, and keeps one repo with repo=', async () => {
    const { base, flowCalls } = await setup(lines())
    await summaryOf(base)
    await summaryOf(base, '?since=2026-11-01T00:00:00.000Z')
    expect(flowCalls).toEqual([THIRTY_DAYS_BACK, '2026-11-01T00:00:00.000Z'])
    const one = await (await summaryOf(base, '?repo=acme/widgets')).json()
    expect(one.stories).toBe(3)
  })

  it('refuses a request with no token, a since that is not a time and an unknown query key', async () => {
    const { base } = await setup([])
    expect((await fetch(`${base}/api/lifecycle`)).status).toBe(401)
    expect((await summaryOf(base, '?since=yesterday')).status).toBe(400)
    expect((await summaryOf(base, '?kind=story')).status).toBe(400)
  })
})

describe('hub GET /api/lifecycle stages (v2 flow board)', () => {
  it('lists each stage\'s stories newest first, capped at 20, with number, label and the past-dwell flag, and keeps the board', async () => {
    const lines: ArchivedEntry[] = []
    // 22 stories enter Building one minute apart and none leaves it, so no stage dwell is known and none is past it.
    for (let i = 1; i <= 22; i += 1) {
      const subject = `acme/widgets#${i}`
      lines.push(line(0, subject, null, { state: 'Approve' }), line(i, subject, { state: 'Approve' }, { state: 'Ready', work: 'working' }))
    }
    const { base } = await setup(lines)
    const body = await (await summaryOf(base)).json()
    expect(body.board.length).toBeGreaterThan(0)
    const building = body.stages.find((s: { stage: string }) => s.stage === 'Building')
    expect(building.stories).toHaveLength(20)
    expect(building.stories[0]).toMatchObject({ subject: 'acme/widgets#22', number: 22, repo: 'acme/widgets', label: 'working' })
    expect(building.stories[0].pastDwell).toBe(false)
    expect(building.stories[19].number).toBe(3)
    expect(building.stories[19].sinceMs).toBeGreaterThan(building.stories[0].sinceMs)
  })

  it('flags a story past the usual dwell of its stage', async () => {
    const lines: ArchivedEntry[] = [...story('acme/widgets#1'), ...story('acme/widgets#2'), line(0, 'acme/widgets#3', null, { state: 'Approve' }), line(1, 'acme/widgets#3', { state: 'Approve' }, { state: 'Ready', work: 'working' })]
    const { base } = await setup(lines)
    const body = await (await summaryOf(base)).json()
    const building = body.stages.find((s: { stage: string }) => s.stage === 'Building')
    expect(building.stories.map((s: { number: number; pastDwell: boolean }) => [s.number, s.pastDwell])).toEqual([[3, true]])
  })
})
