// FRAME-2 (#1468): `buildFrame()` turns the bridge's `/api/rows` and `/api/system/activity` bodies into the payload the wall frame polls.
import { describe, expect, it } from 'vitest'
import type { BusyWork, IssueRef } from '../../src/core/model.js'
import { buildFrame, type FrameSources } from '../../src/frame/build-frame.js'
import { makeHealth, makeRow, ready } from '../helpers/page-row.js'
import type { PageRow } from '../../src/core/page-rows-types.js'

const NOW = new Date('2026-11-02T18:32:00.000Z')
const T = NOW.getTime()
const MIN = 60_000

const busy = (work: BusyWork) => ({ kind: 'busy' as const, work, facts: { kind: 'ready' as const } })
const thread = { threadId: 'dk.x.1' }

/** One row on `machine` (null: the key carries no machine label). */
function rowOn(n: number, machine: string | null, work: BusyWork, over: Partial<PageRow> = {}): PageRow {
  return makeRow({ n, kind: 'pr', state: busy(work), over: { threadMachine: machine, ...over } })
}

/** The two bodies a bridge answers: `rows` from `/api/rows`, `activity` from `/api/system/activity`. */
function fakeBridge(rows: PageRow[], over: { unreachable?: { id: string; label: string; reason: string }[]; machines?: FrameSources['activity']['machines']; environmentLabels?: Record<string, string> } = {}): FrameSources {
  return {
    now: NOW,
    localLabel: 'Alpha',
    rows: { rows, health: makeHealth({ unreachable: over.unreachable ?? [], environmentLabels: over.environmentLabels ?? {} }) },
    activity: {
      machines: over.machines ?? [
        { host: 'Alpha-2.local', points: [{ t: T - 2 * MIN, running: 3 }] },
        { host: 'Beta.local', points: [{ t: T - 2 * MIN, running: 1 }] },
      ],
    },
  }
}

const twoEnvironments = (): FrameSources =>
  fakeBridge([
    rowOn(1, 'This machine', { kind: 'working', thread, lastActivityAt: new Date(T - 4 * MIN).toISOString() }),
    rowOn(2, 'Beta', { kind: 'asking', thread, question: 'Which port?' }),
  ])

describe('buildFrame', () => {
  it('returns asOf, environments and incidents for a bridge with two environments', () => {
    const frame = buildFrame(twoEnvironments())
    expect(frame.asOf).toBe(NOW.toISOString())
    expect(frame.environments.map((e) => ({ id: e.id, label: e.label, reachable: e.reachable }))).toEqual([
      { id: 'alpha', label: 'Alpha', reachable: true },
      { id: 'beta', label: 'Beta', reachable: true },
    ])
    for (const env of frame.environments) expect(Object.keys(env).sort()).toEqual(['counts', 'id', 'label', 'reachable', 'series', 'threads'])
    expect(frame.incidents).toEqual([])
  })

  it('lists each thread with a ref, a state and minutes, and no title', () => {
    const alpha = buildFrame(twoEnvironments()).environments[0]
    expect(alpha?.threads).toEqual([{ ref: 'o/r#1', state: 'working', ageMin: null, lastActivityMin: 4, stalled: false }])
  })

  it('fills ageMin for a working thread from threadStartedAt', () => {
    const rows = [
      rowOn(1, 'This machine', { kind: 'working', thread, lastActivityAt: new Date(T - 4 * MIN).toISOString() }, { threadStartedAt: new Date(T - 47 * MIN).toISOString() }),
      rowOn(2, 'This machine', { kind: 'delegating', thread, children: 2, lastActivityAt: new Date(T - 1 * MIN).toISOString() }, { threadStartedAt: new Date(T - 12 * MIN).toISOString() }),
    ]
    const alpha = buildFrame(fakeBridge(rows)).environments[0]
    expect(alpha?.threads).toEqual([
      { ref: 'o/r#1', state: 'working', ageMin: 47, lastActivityMin: 4, stalled: false },
      { ref: 'o/r#2', state: 'working', ageMin: 12, lastActivityMin: 1, stalled: false },
    ])
  })

  it('leaves ageMin null for a working thread whose row has no threadStartedAt', () => {
    const row = rowOn(1, 'This machine', { kind: 'working', thread, lastActivityAt: new Date(T - 4 * MIN).toISOString() }, { threadStartedAt: null })
    expect(buildFrame(fakeBridge([row])).environments[0]?.threads[0]).toMatchObject({ ageMin: null, lastActivityMin: 4 })
  })

  it('keeps ageMin null for an asking thread that has a threadStartedAt', () => {
    const row = rowOn(1, 'This machine', { kind: 'asking', thread, question: 'Which port?' }, { threadStartedAt: new Date(T - 30 * MIN).toISOString() })
    expect(buildFrame(fakeBridge([row])).environments[0]?.threads[0]).toMatchObject({ state: 'waiting', ageMin: null })
  })

  const kinds: Array<[string, BusyWork, string]> = [
    ['working', { kind: 'working', thread, lastActivityAt: new Date(T).toISOString() }, 'working'],
    ['delegating', { kind: 'delegating', thread, children: 2, lastActivityAt: new Date(T).toISOString() }, 'working'],
    ['asking', { kind: 'asking', thread, question: 'q' }, 'waiting'],
    ['stalled', { kind: 'stalled', thread, why: 'quiet', since: new Date(T - 30 * MIN).toISOString() }, 'stalled'],
    ['failed', { kind: 'failed', launch: { threadId: 'dk.x.2', kind: 'fix' }, why: 't3-rejected', at: new Date(T - 5 * MIN).toISOString() }, 'failed'],
    ['starting', { kind: 'starting', launch: { threadId: 'dk.x.3', kind: 'fix' }, listed: true, since: new Date(T).toISOString() }, 'idle'],
    ['ended', { kind: 'ended', thread, ending: { kind: 'claims-done' }, draining: false }, 'idle'],
  ]
  it.each(kinds)('counts a %s thread as %s', (_kind, work, bucket) => {
    const frame = buildFrame(fakeBridge([rowOn(1, 'Beta', work)]))
    const beta = frame.environments.find((e) => e.id === 'beta')
    expect(beta?.counts).toEqual({ working: 0, waiting: 0, blocked: 0, failed: 0, stalled: 0, idle: 0, [bucket]: 1 })
  })

  it('counts an idle row with a thread as idle, an idle row with none not at all, and a row with a blocker as blocked', () => {
    const blocker: IssueRef = { ref: 'o/r#9', state: 'open' }
    const frame = buildFrame(
      fakeBridge([
        makeRow({ n: 1, state: ready, over: { threadMachine: 'Beta' } }),
        makeRow({ n: 2, state: ready }),
        makeRow({ n: 3, state: ready, over: { threadMachine: 'Beta', blockedBy: [blocker] } }),
      ]),
    )
    expect(frame.environments.find((e) => e.id === 'beta')?.counts).toEqual({ working: 0, waiting: 0, blocked: 1, failed: 0, stalled: 0, idle: 1 })
  })

  it('counts a row blocked only by an issue GitHub does not list, which has no ref, as blocked (#4829)', () => {
    const frame = buildFrame(fakeBridge([makeRow({ n: 4, state: { kind: 'idle', t3: 'ok', facts: { kind: 'blocked', refs: [] } }, over: { threadMachine: 'Beta', blockedBy: [] } })]))
    expect(frame.environments.find((e) => e.id === 'beta')?.counts).toMatchObject({ blocked: 1, idle: 0 })
  })

  it('builds the series from /api/system/activity in 288 five-minute buckets ending at the current one', () => {
    const bucket = Math.floor(T / (5 * MIN)) * 5 * MIN
    const frame = buildFrame(
      fakeBridge([], {
        machines: [{ host: 'Beta.local', points: [{ t: bucket - 1, running: 2 }, { t: bucket - 3 * MIN, running: 5 }, { t: bucket + MIN, running: 1 }] }],
      }),
    )
    const series = frame.environments.find((e) => e.id === 'beta')?.series ?? []
    expect(series).toHaveLength(288)
    expect(series.at(-1)).toEqual([bucket, 1])
    expect(series.at(-2)).toEqual([bucket - 5 * MIN, 5])
    expect(series[0]?.[0]).toBe(bucket - 287 * 5 * MIN)
    expect(series[0]?.[1]).toBeNull()
    for (let i = 1; i < series.length; i++) expect((series[i]?.[0] ?? 0) - (series[i - 1]?.[0] ?? 0)).toBe(5 * MIN)
  })

  it('carries no title, question or detail prose from rows shaped like the live ones', () => {
    const leaky = makeRow({
      n: 7,
      kind: 'story',
      state: { kind: 'busy', work: { kind: 'asking', thread, question: 'SECRET-QUESTION-TEXT' }, facts: { kind: 'needs-owner', need: 'answer', detail: 'SECRET-DETAIL-PROSE' } },
      over: { threadMachine: 'Beta', title: 'SECRET-STORY-TITLE', questions: ['SECRET-QUESTIONS-ARRAY'], about: 'SECRET-ABOUT', threadNote: 'SECRET-NOTE', why: 'SECRET-WHY' },
    })
    const failed = rowOn(8, null, { kind: 'failed', launch: { threadId: 'dk.x.4', kind: 'fix' }, why: 'worktree', at: new Date(T - MIN).toISOString() }, { title: 'SECRET-PR-TITLE' })
    const json = JSON.stringify(buildFrame(fakeBridge([leaky, failed])))
    expect(json).toContain('o/r#7')
    expect(json).not.toMatch(/SECRET/)
  })

  it('marks only the environment in health.unreachable as unreachable', () => {
    const sources = fakeBridge([rowOn(1, 'This machine', { kind: 'asking', thread, question: 'q' })], { unreachable: [{ id: 'beta-t3', label: 'Beta', reason: 'connect ECONNREFUSED' }] })
    const frame = buildFrame(sources)
    expect(frame.environments.map((e) => [e.id, e.reachable])).toEqual([
      ['alpha', true],
      ['beta', false],
    ])
    expect(JSON.stringify(frame)).not.toContain('ECONNREFUSED')
  })

  it('puts the activity host Alpha-2.local and the row machine Alpha on one environment', () => {
    const frame = buildFrame(fakeBridge([rowOn(1, 'Alpha', { kind: 'working', thread, lastActivityAt: new Date(T).toISOString() })]))
    const alpha = frame.environments.filter((e) => e.id === 'alpha')
    expect(alpha).toHaveLength(1)
    expect(alpha[0]?.counts.working).toBe(1)
    expect(alpha[0]?.series.at(-1)?.[1]).toBe(3)
    expect(frame.environments.map((e) => e.id)).toEqual(['alpha', 'beta'])
  })

  it('lists the 5 newest failed rows as incidents, newest first, with owner/repo#N refs', () => {
    const at = (n: number) => new Date(T - n * 60 * MIN).toISOString()
    const failedRows = [3, 1, 6, 2, 5, 4].map((hoursAgo, i) => rowOn(10 + i, i === 0 ? 'Beta' : null, { kind: 'failed', launch: { threadId: `dk.f.${i}`, kind: 'fix' }, why: 't3-rejected', at: at(hoursAgo) }, { title: `Title ${i}` }))
    const frame = buildFrame(fakeBridge(failedRows))
    expect(frame.incidents).toHaveLength(5)
    expect(frame.incidents.map((i) => i.ref)).toEqual(['o/r#11', 'o/r#13', 'o/r#10', 'o/r#15', 'o/r#14'])
    expect(frame.incidents[0]).toEqual({ t: T - 60 * MIN, envId: 'alpha', ref: 'o/r#11', kind: 't3-rejected' })
    expect(frame.incidents.find((i) => i.ref === 'o/r#10')?.envId).toBe('beta')
    for (let i = 1; i < frame.incidents.length; i++) expect((frame.incidents[i - 1]?.t ?? 0) >= (frame.incidents[i]?.t ?? 0)).toBe(true)
  })
})

// FRAME-16 (#1730): Seen keys on the launch record id, so a failed problem carries it; no other kind does.
describe('buildFrame: the launch id of a failed problem', () => {
  const failedWork: BusyWork = { kind: 'failed', launch: { threadId: 'dk.f.9', kind: 'fix' }, why: 't3-rejected', at: new Date(T - 60 * MIN).toISOString() }

  it('carries the launch thread id on a failed problem', () => {
    const frame = buildFrame(fakeBridge([rowOn(40, null, failedWork)]))
    expect(frame.problems).toEqual([expect.objectContaining({ kind: 'failed', launchId: 'dk.f.9' })])
  })

  it('carries no launch id on a stalled problem', () => {
    const frame = buildFrame(fakeBridge([rowOn(41, 'Beta', { kind: 'working', thread, lastActivityAt: new Date(T - 40 * MIN).toISOString() })]))
    for (const problem of frame.problems) expect(problem).not.toHaveProperty('launchId')
  })
})

describe('buildFrame: the autostart pause', () => {
  it('is null when the bridge limits were not read', () => {
    expect(buildFrame(fakeBridge([])).autostart).toBeNull()
  })

  it('names the bridge machine and the time each scope was paused', () => {
    const frame = buildFrame({ ...fakeBridge([]), limits: { machine: { autostartPausedAt: '2026-11-03T01:00:00.000Z' }, total: {} } })
    expect(frame.autostart).toMatchObject({ localEnvId: 'alpha', machineSince: '2026-11-03T01:00:00.000Z', totalSince: null })
  })

  // docketship#3517: each machine's own pause, keyed by environment id; a machine whose read failed is absent.
  it('names each machine\'s pause by environment id, the frame machine included', () => {
    const frame = buildFrame({
      ...fakeBridge([]),
      limits: { machine: { autostartPausedAt: '2026-11-03T01:00:00.000Z' }, total: {} },
      machineLimits: { 'Beta.local': { autostartPausedAt: '2026-11-03T02:00:00.000Z' }, gamma: {} },
    })
    expect(frame.autostart?.machines).toEqual({ alpha: '2026-11-03T01:00:00.000Z', beta: '2026-11-03T02:00:00.000Z', gamma: null })
  })

  it('leaves machines empty of other machines when none was read', () => {
    const frame = buildFrame({ ...fakeBridge([]), limits: { machine: {}, total: {} } })
    expect(frame.autostart?.machines).toEqual({ alpha: null })
  })
})

// FRAME-1510 (#1510): a failed row has no thread, so its `launchEnvironmentId` names the machine the launch failed on.
describe('buildFrame: a failed launch\'s machine', () => {
  const failedWork = (hoursAgo: number): BusyWork => ({ kind: 'failed', launch: { threadId: 'dk.f.1', kind: 'fix' }, why: 't3-rejected', at: new Date(T - hoursAgo * 60 * MIN).toISOString() })

  it('files a failed row launched on Beta as a Beta incident and a Beta failed count', () => {
    const frame = buildFrame(fakeBridge([rowOn(20, null, failedWork(1), { launchEnvironmentId: 'beta' })]))
    expect(frame.incidents.map((i) => i.envId)).toEqual(['beta'])
    expect(frame.environments.find((e) => e.id === 'beta')?.counts.failed).toBe(1)
    expect(frame.environments.find((e) => e.id === 'alpha')?.counts.failed).toBe(0)
  })

  it('files a failed row whose launch ran locally under the bridge\'s own environment', () => {
    const frame = buildFrame(fakeBridge([rowOn(21, null, failedWork(1), { launchEnvironmentId: null })]))
    expect(frame.incidents.map((i) => i.envId)).toEqual(['alpha'])
    expect(frame.environments.find((e) => e.id === 'alpha')?.counts.failed).toBe(1)
    expect(frame.environments.find((e) => e.id === 'beta')?.counts.failed).toBe(0)
  })

  it('names a machine only the failed launch mentions, labelled by its environment id', () => {
    const frame = buildFrame(fakeBridge([rowOn(22, null, failedWork(1), { launchEnvironmentId: 'saturn' })], { machines: [] }))
    expect(frame.incidents.map((i) => i.envId)).toEqual(['saturn'])
    expect(frame.environments.find((e) => e.id === 'saturn')).toMatchObject({ label: 'saturn', counts: { failed: 1 } })
  })

  it('keeps the label the machine\'s own rows and activity give it', () => {
    const frame = buildFrame(fakeBridge([rowOn(23, null, failedWork(1), { launchEnvironmentId: 'beta' }), rowOn(24, 'Beta', { kind: 'asking', thread, question: 'Which port?' })]))
    expect(frame.environments.find((e) => e.id === 'beta')?.label).toBe('Beta')
  })

  it('files a row whose thread names a machine under the thread\'s machine, not the launch\'s', () => {
    const work: BusyWork = { kind: 'working', thread, lastActivityAt: new Date(T - MIN).toISOString() }
    const frame = buildFrame(fakeBridge([rowOn(25, 'Beta', work, { launchEnvironmentId: 'alpha' })]))
    expect(frame.environments.find((e) => e.id === 'beta')?.counts.working).toBe(1)
  })
})

// FRAME-1556 (#1556): a config entry whose `id` differs from its `label` (id `m2`, label `Beta`) is one machine, not two.
describe('buildFrame: a launch environment id that differs from its label', () => {
  const failed: BusyWork = { kind: 'failed', launch: { threadId: 'dk.f.2', kind: 'fix' }, why: 't3-rejected', at: new Date(T - 60 * MIN).toISOString() }
  const working: BusyWork = { kind: 'working', thread, lastActivityAt: new Date(T - MIN).toISOString() }
  const environmentLabels = { m2: 'Beta' }

  it('yields one frame environment, beta, holding a failed row launched on m2 and a working thread on Beta', () => {
    const frame = buildFrame(fakeBridge([rowOn(30, null, failed, { launchEnvironmentId: 'm2' }), rowOn(31, 'Beta', working)], { environmentLabels, machines: [] }))
    expect(frame.environments.map((e) => e.id)).toEqual(['alpha', 'beta'])
    const beta = frame.environments.find((e) => e.id === 'beta')
    expect(beta).toMatchObject({ label: 'Beta', counts: { failed: 1, working: 1 } })
    expect(beta?.threads.map((t) => t.state).sort()).toEqual(['failed', 'working'])
    expect(frame.incidents.map((i) => i.envId)).toEqual(['beta'])
  })

  it('files a failed row launched on m2 under beta when no thread names Beta', () => {
    const frame = buildFrame(fakeBridge([rowOn(32, null, failed, { launchEnvironmentId: 'm2' })], { environmentLabels, machines: [] }))
    expect(frame.environments.find((e) => e.id === 'beta')).toMatchObject({ label: 'Beta', counts: { failed: 1 } })
    expect(frame.environments.some((e) => e.id === 'm2')).toBe(false)
  })

  it('marks beta unreachable when health.unreachable lists id m2 with label Beta', () => {
    const frame = buildFrame(fakeBridge([rowOn(33, null, failed, { launchEnvironmentId: 'm2' })], { environmentLabels, machines: [], unreachable: [{ id: 'm2', label: 'Beta', reason: 'connect ECONNREFUSED' }] }))
    expect(frame.environments.find((e) => e.id === 'beta')?.reachable).toBe(false)
  })
  it('counts and lists only failures within 6 h of now (FRAME-8, #1722)', () => {
    const failedAt = (n: number, hoursAgo: number) => rowOn(n, null, { kind: 'failed', launch: { threadId: `dk.f.${n}`, kind: 'fix' }, why: 'worktree', at: new Date(T - hoursAgo * 60 * MIN).toISOString() })
    const frame = buildFrame(fakeBridge([failedAt(1, 7), failedAt(2, 2)]))
    expect(frame.incidents.map((i) => i.ref)).toEqual(['o/r#2'])
    expect(frame.environments.find((e) => e.id === 'alpha')?.counts.failed).toBe(1)
  })

  it('copies rows.health.asOf into health.bridgeAsOf (FRAME-8, #1722)', () => {
    const sources = fakeBridge([])
    sources.rows.health = makeHealth({ asOf: '2026-11-02T18:31:30.000Z' })
    expect(buildFrame(sources).health).toEqual({ bridgeAsOf: '2026-11-02T18:31:30.000Z' })
  })

  it('carries pace when the closes are given and null when they are not', () => {
    const closes = [{ closedAt: new Date(T - 60 * MIN).toISOString() }]
    const withCloses = buildFrame({ ...twoEnvironments(), closes, paceTarget: 45, tzOffsetMin: 0 })
    expect(withCloses.pace).toMatchObject({ closedToday: 1, target: 45, median7d: 0 })
    expect(buildFrame(twoEnvironments()).pace).toBeNull()
    expect(buildFrame({ ...twoEnvironments(), closes: null, paceTarget: 45, tzOffsetMin: 0 }).pace).toBeNull()
  })
})

describe('buildFrame supply', () => {
  it('carries the supply block through and reads null when the source has none', () => {
    const supply = { queue: 38, closesPerHour: 5.1, runwayH: 7.5, dryAt: '2026-11-03T02:02:00.000Z', autostartFull: false, startsToday: { auto: 4, manual: 1 } }
    expect(buildFrame({ ...fakeBridge([]), supply }).supply).toEqual({ ...supply, accounts: null, burnPctPerH: null, tokensLastTo: null, sevenDayWarning: false })
    expect(buildFrame(fakeBridge([])).supply).toBeNull()
  })

  it('merges the token outlook into supply, and reads null token fields when the tokens source is absent or null', () => {
    const supply = { queue: 38, closesPerHour: 5.1, runwayH: 7.5, dryAt: '2026-11-03T02:02:00.000Z', autostartFull: false, startsToday: { auto: 4, manual: 1 } }
    const tokens = { accounts: [{ label: 'Account 1', leftPct: 80, resetAt: null, lastSeenMin: null }], burnPctPerH: 12, tokensLastTo: 'after reset', sevenDayWarning: true }
    expect(buildFrame({ ...fakeBridge([]), supply, tokens }).supply).toEqual({ ...supply, ...tokens })
    expect(buildFrame({ ...fakeBridge([]), supply, tokens: null }).supply?.accounts).toBeNull()
  })
})

describe('buildFrame runway labels (#3876)', () => {
  const account = (key: string, label: string, kind = 'claude-subscription'): { key: string; label: string; kind: string } => ({ key, label, kind })
  const series = (used: number): Array<[number, number]> => [[T - 10 * MIN, used], [T - 5 * MIN, used]]

  it('labels each runway account with the name the board row carries, so the page joins the two blocks by name', () => {
    // The hub names accounts `Team account 1`, `Team account 2` and `Ultra account 1`; the board shows `Team 1`, `Team 2` and `Ultra` (src/core/runway-view.ts displayNames).
    const runway = {
      accounts: [account('t1', 'Team account 1'), account('t2', 'Team account 2'), account('u1', 'Ultra account 1'), account('me', 'Maya Work'), account('or', 'OpenRouter', 'openrouter')],
      series: { t1: series(20), t2: series(30), u1: series(40), me: series(50), or: series(60) },
    }
    expect(buildFrame({ ...fakeBridge([]), runway }).runway?.accounts.map((a) => a.label)).toEqual(['Team 1', 'Team 2', 'Ultra', 'Maya Work'])
  })
})
