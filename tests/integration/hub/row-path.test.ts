// STL-7: `GET /api/rows/{id}/path` answers a row's path through its state machine from the entries its `rowPath` reader returns. The reader is a stub here: it records what the route asks for and returns
// archive lines. `tests/integration/hub-row-path.test.ts` runs the route over the hub's own archive.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/index.ts'
import type { ArchivedEntry } from '../../../packages/hub/src/rows/row-log-archive.ts'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
const NOW = '2026-11-19T12:00:00.000Z'
/** 90 days before NOW. */
const NINETY_DAYS_BACK = '2026-08-21T12:00:00.000Z'
const SUBJECT = 'acme/widgets#30'

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const line = (at: string, subject: string, entry: Record<string, unknown>, layer: ArchivedEntry['layer'] = 'core', kind: ArchivedEntry['kind'] = 'transition'): ArchivedEntry => ({ at, subject, layer, kind, host: 'alpha', entry })
const moved = (at: string, before: string | null, after: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  before: before === null ? null : { state: before },
  after: { state: after, decidedBy: `row-${after.toLowerCase()}` },
  window: { since: '2026-11-19T10:00:00.000Z', until: at },
  cause: [],
  ...extra,
})

/** A hub whose `rowPath` reader returns `lines` and records the (subject, since) of each call. */
async function setup(lines: readonly ArchivedEntry[] = []) {
  const calls: Array<{ subject: string; since: string }> = []
  const app = createHubApp({ token: TOKEN, version: '1', rows: { now: () => new Date(NOW) }, rowPath: async (subject, since) => { calls.push({ subject, since }); return lines } })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return { base, calls }
}

const pathOf = (base: string, key: string, query = '') => fetch(`${base}/api/rows/${encodeURIComponent(key)}/path${query}`, { headers: auth })

describe('hub GET /api/rows/{id}/path', () => {
  it('answers the subject, its kind, its current state and its steps with the cause and time in state of each', async () => {
    const { base } = await setup([
      line('2026-11-19T10:00:00.000Z', SUBJECT, moved('2026-11-19T10:00:00.000Z', null, 'Ready', { window: { since: null, until: '2026-11-19T10:00:00.000Z' } })),
      line('2026-11-19T11:00:00.000Z', SUBJECT, moved('2026-11-19T11:00:00.000Z', 'Ready', 'Answer', { cause: [{ kind: 'webhook', ref: 'delivery-1', at: '2026-11-19T10:59:00.000Z', detail: 'issue_comment' }] })),
    ])
    const res = await pathOf(base, `story:${SUBJECT}`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      subject: SUBJECT,
      kind: 'story',
      current: 'Answer',
      steps: [
        { n: 1, at: '2026-11-19T10:00:00.000Z', from: null, to: 'Queued', decidedBy: 'row-ready', reason: 'row-ready', cause: [], windowMs: null, dwellMs: 3_600_000, sincePreviousMs: null },
        { n: 2, at: '2026-11-19T11:00:00.000Z', from: 'Queued', to: 'Answer', decidedBy: 'row-answer', reason: 'row-answer', cause: [{ kind: 'webhook', ref: 'delivery-1', at: '2026-11-19T10:59:00.000Z', detail: 'issue_comment' }], windowMs: 3_600_000, dwellMs: null, sincePreviousMs: 3_600_000 },
      ],
      summary: { phase: 'Answer', sinceMs: 3_600_000, totals: { owner: 3_600_000, queued: 3_600_000, working: 0, held: 0, closed: 0 }, loops: [], emptyTurns: 0, emptyRun: 0, looping: false },
    })
  })

  it('reads the log subject of the row id, and the last 90 days', async () => {
    const { base, calls } = await setup()
    await pathOf(base, `story:${SUBJECT}`)
    await pathOf(base, 'epic:acme/widgets#31')
    await pathOf(base, 'pr:acme/widgets#5')
    expect(calls).toEqual([
      { subject: SUBJECT, since: NINETY_DAYS_BACK },
      { subject: 'acme/widgets#31', since: NINETY_DAYS_BACK },
      { subject: 'pr:acme/widgets#5', since: NINETY_DAYS_BACK },
    ])
  })

  it('answers the summary, the loops and the reason of each step, and the hub clock ends the last step', async () => {
    const at = (minutes: number): string => new Date(Date.parse('2026-11-19T10:00:00.000Z') + minutes * 60_000).toISOString()
    const turn = (minutes: number, before: string | null, after: string, work: string, by: string): ArchivedEntry =>
      line(at(minutes), SUBJECT, { before: before === null ? null : { state: before }, after: { state: after, decidedBy: by, work, rowKind: 'story' }, cause: [] })
    const { base } = await setup([
      turn(0, null, 'Ready', 'working', 'ready'),
      turn(10, 'Ready', 'Answer', 'ended', 'answer'),
      turn(20, 'Answer', 'Ready', 'working', 'ready'),
      turn(30, 'Ready', 'Answer', 'ended', 'answer'),
      turn(40, 'Answer', 'Ready', 'working', 'ready'),
      turn(50, 'Ready', 'Answer', 'ended', 'answer'),
    ])
    const body: unknown = await (await pathOf(base, `story:${SUBJECT}`)).json()
    expect(body).toMatchObject({
      current: 'Answer',
      steps: [{ to: 'Working', reason: expect.any(String) }, { to: 'Answer', decidedBy: 'answer', reason: expect.any(String) }, {}, {}, {}, {}],
      // NOW is 2026-11-19T12:00; the last step began at 10:50.
      summary: { phase: 'Answer', sinceMs: 70 * 60_000, loops: [{ phase: 'Answer', count: 3 }], looping: true, totals: { working: 30 * 60_000, owner: (20 + 70) * 60_000 } },
    })
  })

  it('names the kind from the row id: story, epic, and none for a pull request', async () => {
    const { base } = await setup()
    const bodies = await Promise.all(['story:acme/widgets#30', 'epic:acme/widgets#31', 'pr:acme/widgets#5'].map(async (key) => (await pathOf(base, key)).json()))
    expect(bodies).toMatchObject([{ kind: 'story' }, { kind: 'epic' }, { kind: null }])
  })

  it('answers an empty path for a subject with no entries', async () => {
    const { base } = await setup()
    expect(await (await pathOf(base, 'story:acme/widgets#99')).json()).toEqual({ subject: 'acme/widgets#99', kind: 'story', current: null, steps: [], summary: { phase: null, sinceMs: null, totals: { owner: 0, queued: 0, working: 0, held: 0, closed: 0 }, loops: [], emptyTurns: 0, emptyRun: 0, looping: false } })
  })

  it('leaves out the entries that are no state change: an action attempt and a transition with no state name', async () => {
    const { base } = await setup([
      line('2026-11-19T10:00:00.000Z', SUBJECT, { op: 'start', outcome: 'accepted' }, 'action', 'attempt'),
      line('2026-11-19T10:30:00.000Z', SUBJECT, { before: { label: 'a' }, after: { label: 'b' } }),
      line('2026-11-19T11:00:00.000Z', SUBJECT, moved('2026-11-19T11:00:00.000Z', null, 'Ready')),
    ])
    expect(await (await pathOf(base, `story:${SUBJECT}`)).json()).toMatchObject({ steps: [{ n: 1, to: 'Queued' }] })
  })

  it('answers 400 for an id that is no subject key, for an id that is not URL-encoded text, and for a query it does not take', async () => {
    const { base } = await setup()
    expect((await fetch(`${base}/api/rows/not-a-key/path`, { headers: auth })).status).toBe(400)
    expect((await fetch(`${base}/api/rows/%E0%A4%A/path`, { headers: auth })).status).toBe(400)
    expect((await pathOf(base, `story:${SUBJECT}`, '?bogus=1')).status).toBe(400)
  })
})
