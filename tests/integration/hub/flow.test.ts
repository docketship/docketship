// STL-9: `GET /api/flow` answers the flow across stories from the row log archive. The log is a real one (`createRowLog` over `createNodeRowLogArchive` in a temp directory): rows go in as the hub's derive passes
// would give them, and the route reads the archive's day files back. Only the hub's clock is fixed.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import type { Row, SubjectKey } from '../../../src/core/model.js'
import { createHubApp } from '../../../packages/hub/src/index.ts'
import { createRowLog } from '../../../packages/hub/src/rows/row-log.js'
import { createNodeRowLogArchive, readRowLogArchive } from '../../../packages/hub/src/rows/row-log-archive.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { tmpDir } from '../../helpers/tmp.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
const NOW = '2026-11-19T12:00:00.000Z'
/** 30 days before NOW. */
const THIRTY_DAYS_BACK = '2026-10-20T12:00:00.000Z'
const at = (minutes: number): string => new Date(Date.parse('2026-11-19T10:00:00.000Z') + minutes * 60_000).toISOString()

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const key = (kind: 'story' | 'epic', subject: string): SubjectKey => `${kind}:${subject}`

/** A row of `kind` that a thread works on (Ready, Working) or that waits in `state` (no thread). */
function row(kind: 'story' | 'epic', subject: string, state: string, working: boolean): Row {
  const repo = subject.slice(0, subject.indexOf('#'))
  return {
    key: key(kind, subject),
    kind,
    repo,
    title: subject,
    url: '',
    state: working
      ? { kind: 'busy', work: { kind: 'working', thread: { threadId: `t-${subject}` }, lastActivityAt: NOW }, facts: { kind: 'ready' } }
      : { kind: 'idle', facts: { kind: 'ready' }, t3: 'ok' },
    presentation: { section: working ? 'running' : 'needs-you', label: state, actions: [] },
    annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false },
    hidden: false,
    decided: { by: `row-${state.toLowerCase()}`, state },
  }
}

/** A hub over an archive that a real row log wrote: story 1 asks 3 times, story 2 once, an epic once, and another repo's story 3 times. */
async function setup() {
  const dir = tmpDir('flow-archive-')
  let clock = at(0)
  const log = createRowLog(createMemoryStateStore(), () => clock, 'host-a', createNodeRowLogArchive(dir, () => undefined))
  const play = async (minutes: number, rows: Row[]): Promise<void> => {
    clock = at(minutes)
    log.observeCore(rows)
    await log.flush()
  }
  const A = 'acme/app#1'
  const B = 'acme/app#2'
  const E = 'acme/app#9'
  const O = 'other/lib#1'
  await play(0, [row('story', A, 'Ready', true), row('story', B, 'Ready', true), row('epic', E, 'Proposed', false), row('story', O, 'Ready', true)])
  for (let turn = 0; turn < 3; turn += 1) {
    await play(10 + turn * 30, [row('story', A, 'Answer', false), row('story', O, 'Answer', false)])
    await play(30 + turn * 30, [row('story', A, 'Ready', true), row('story', O, 'Ready', true)])
  }
  await play(15, [row('story', B, 'Answer', false), row('epic', E, 'Verify', false)])
  const calls: string[] = []
  const rowFlow = async (since: string) => {
    calls.push(since)
    return readRowLogArchive(dir, { since })
  }
  const app = createHubApp({ token: TOKEN, version: '1', rows: { now: () => new Date(NOW) }, rowFlow })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return { base, calls }
}

const flowOf = (base: string, query = '') => fetch(`${base}/api/flow${query}`, { headers: auth })

describe('hub GET /api/flow', () => {
  it('answers the edge counts, the loop and the looping story that the row log wrote, for stories of every repo', async () => {
    const { base } = await setup()
    const res = await flowOf(base)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ kind: 'story', stories: 3 })
    expect(body.edges).toContainEqual({ from: 'Working', to: 'Answer', count: 7, stories: 3, medianFromMs: expect.any(Number) })
    expect(body.edges).toContainEqual({ from: 'Answer', to: 'Working', count: 6, stories: 2, medianFromMs: 20 * 60_000 })
    expect(body.loops).toEqual([{ outcome: 'Answer', stories: 2, total: 6, maxPerStory: 3 }])
    expect(body.loopingNow.map((item: { subject: string }) => item.subject).sort()).toEqual(['acme/app#1', 'other/lib#1'])
    expect(body.loopingNow[0]).toMatchObject({ kind: 'story', current: 'Working', loopText: 'asked 3 times' })
  })

  it('reads the archive from 30 days before the hub clock unless since is given', async () => {
    const { base, calls } = await setup()
    await flowOf(base)
    await flowOf(base, '?since=2026-11-01T00:00:00.000Z')
    expect(calls).toEqual([THIRTY_DAYS_BACK, '2026-11-01T00:00:00.000Z'])
  })

  it('keeps one repo with repo=, and epics with kind=epic', async () => {
    const { base } = await setup()
    const one = await (await flowOf(base, '?repo=acme/app')).json()
    expect(one).toMatchObject({ stories: 2, loops: [{ outcome: 'Answer', stories: 1, total: 3, maxPerStory: 3 }] })
    expect(one.loopingNow.map((item: { subject: string }) => item.subject)).toEqual(['acme/app#1'])
    const epics = await (await flowOf(base, '?kind=epic')).json()
    expect(epics).toMatchObject({ kind: 'epic', stories: 1, loopingNow: [], edges: [{ from: 'Proposed', to: 'Verify', count: 1, stories: 1 }] })
  })

  it('refuses a request with no token, a since that is not a time and a kind that is neither story nor epic', async () => {
    const { base } = await setup()
    expect((await fetch(`${base}/api/flow`)).status).toBe(401)
    expect((await flowOf(base, '?since=yesterday')).status).toBe(400)
    expect((await flowOf(base, '?kind=pr')).status).toBe(400)
  })
})

