// docketship#2951, reqts/picker-home-redesign.md piece 2 items 1 to 3: `GET /api/env` answers each connected machine's health (`hot` when its `loadOne` exceeds `maxLoad`, the test that holds
// launches), its thread slots with the reserve for James's own threads, and the pace chips against a 14-day normal. A real hub over a memory store, with fake agents on the real link.
import { WebSocket } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { DEFAULT_COMMAND_TIMEOUT_MS } from '../../../packages/hub/src/agent-link.ts'
import { rig, stopRigs } from '../../helpers/hub-rig.js'
import { setOwner } from '../../../src/core/owner.js'
import { itemBrief, panelBrief } from '../../helpers/home-discuss.ts'
import { fakeClock } from '../../helpers/fakes/clock.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const NOW = '2026-11-10T15:00:00.000Z'
const MIN = 60_000
const GB = 1024 ** 3
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }

const hubs: RunningHub[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  await stopRigs()
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const hub of hubs.splice(0)) await hub.stop()
})

const daysAgo = (n: number, hour = 9): string => new Date(Date.UTC(2026, 10, 10 - n, hour)).toISOString()
const story = (number: number, over: Partial<MirrorIssue> = {}): MirrorIssue => ({
  number, title: `Story ${number}`, state: 'open', stateReason: null, body: '## Done when\n- [ ] it works\n\n## Won\'t\n- Anything else.\n',
  url: `https://github.com/${REPO}/issues/${number}`, updatedAt: '2026-11-09T08:00:00Z', createdAt: '2026-10-01T08:00:00Z',
  labels: [{ name: 'story' }, { name: 'approved' }], comments: [], parent: { number: 1, state: 'open', labels: ['epic'] }, ...over,
})

const epicIssue = (number: number, over: Partial<MirrorIssue> = {}): MirrorIssue => story(number, { title: `EPIC: epic ${number}`, labels: [{ name: 'epic' }], parent: null, ...over })
/** A story under epic `parent`; `done` closes it as completed on that many days ago, `skipped` closes it as not planned (it counts toward the epic's size, not toward the pace). */
const under = (number: number, parent: number, state: 'open' | 'done' | 'skipped', day = 1): MirrorIssue =>
  story(number, {
    parent: { number: parent, state: 'open', labels: ['epic'] },
    ...(state === 'open' ? {} : { state: 'closed', stateReason: state === 'done' ? 'completed' : 'not_planned', closedAt: daysAgo(day) }),
  })
/** A closed epic with `atBuild` stories when it entered Build and `final` stories at its close. */
const closedEpic = (number: number, atBuild: number, final: number): { issues: MirrorIssue[]; row: Record<string, unknown> } => ({
  issues: [epicIssue(number, { state: 'closed', stateReason: 'completed', closedAt: daysAgo(20) }), ...Array.from({ length: final }, (_, i) => under(number * 100 + i, number, 'skipped', 30))],
  row: { repo: REPO, epic: number, phase: 'build', storyCount: atBuild, at: '2026-10-01T00:00:00.000Z' },
})

interface Feeds {
  mergedAt?: string[]
  mergedByRepo?: Array<{ repo: string; at: string }>
  ciRuns?: Array<{ repo: string; startedAt: string; durationMs: number }>
}

async function startHub(over: { maxThreads?: number | null; issues?: MirrorIssue[]; feeds?: Feeds; phaseRows?: Array<Record<string, unknown>>; gh?: { run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> }; defaultBranch?: string | null; branches?: Array<{ name: string; sha: string; checks: 'success' | 'failure' | 'pending' | 'none' }> } = {}) {
  const raw = createMemoryStateStore()
  if (over.phaseRows !== undefined) await raw.putRecords('epic_phase_log', Object.fromEntries(over.phaseRows.map((row, i) => [`row-${i}`, row])))
  const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') })
  const issues = over.issues ?? [story(10)]
  await mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: over.defaultBranch === undefined ? 'develop' : over.defaultBranch, etag: null, ...(over.branches === undefined ? {} : { ext: { branches: over.branches } }) } satisfies MirrorMeta)
  const maxThreads = over.maxThreads === undefined ? 4 : over.maxThreads
  const feeds = over.feeds ?? {}
  const hub = await startHubServer({
    port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, allowCommands: true, writeSamples: true,
    now: () => Date.parse(NOW), rows: { now: () => new Date(NOW) },
    launch: { defaultMachine: 'alpha', config: { default: { modelSelection: { instanceId: 'claudeAgent', model: 'm' }, runtimeMode: 'full-access', interactionMode: 'default', baseBranch: 'develop' }, projects: {}, providers: [], ...(maxThreads === null ? {} : { maxThreads }) } },
    ...(over.gh === undefined ? { env: { mergedAt: async () => feeds.mergedAt ?? [], mergedByRepo: async () => feeds.mergedByRepo ?? [], ciRuns: async () => feeds.ciRuns ?? [] } } : { gh: over.gh }),
  } as Parameters<typeof startHubServer>[0])
  hubs.push(hub)
  return hub
}

/** An agent on the real link that reports its host resources. */
async function connectAgent(hub: RunningHub, machineId: string, resources: { loadOne: number; cpuCount: number; availableGb: number; totalGb: number; cpuBusy?: number }, registry?: string[]): Promise<WebSocket> {
  const socket = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  const got: Array<Record<string, unknown>> = []
  socket.on('message', (data) => got.push(JSON.parse(String(data)) as Record<string, unknown>))
  await new Promise((resolve) => socket.once('open', resolve))
  const send = (message: Record<string, unknown>) => socket.send(JSON.stringify({ v: 1, ...message }))
  send({ kind: 'hello', machineId, agentVersion: '0', t3EnvironmentId: null, bootId: `boot-${machineId}`, lastSeq: 0, commandKinds: ['welcome'], ...(registry === undefined ? {} : { registry }) })
  send({ kind: 'snapshot', seq: 1, reason: 'connect', threads: [] })
  for (let i = 0; i < 100 && !got.some((m) => m.kind === 'welcome'); i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  send({ kind: 'samples', resources: { sampledAt: Date.parse(NOW), cpuUtilization: 0.5, cpuCount: resources.cpuCount, availableMemoryBytes: resources.availableGb * GB, totalMemoryBytes: resources.totalGb * GB, loadOne: resources.loadOne, ...(resources.cpuBusy === undefined ? {} : { cpuBusy: resources.cpuBusy }) } })
  return socket
}

interface EnvView {
  owner: { login: string; name: string }
  machines: Array<{ machine: string; state: 'ok' | 'hot'; loadOne: number; maxLoad: number | null; loadPerCore: number; cpuBusy: number | null; freeMemoryPct: number | null; slots: { total: number; busy: number; reserved: number; waiting: number } | null }>
  machinesDown?: Array<{ machine: string; reason: string }>
  reserveSlots: number
  chips: Array<{ id: string; state: string; deltaPct: number | null; today: number; normal: number; day: string }>
  ci: Array<{ repo: string; deltaMin: number }>
  develop: Array<{ repo: string; sha: string }>
  workLeft: { days: number | null; estimate: boolean; addEpicBy: string | null; epics: Array<{ epic: string; days: number }>; repos?: Array<{ repo: string; open: number; outside: number }> }
  series: { days: string[]; repos: Array<{ repo: string; prs: number[]; issues: number[] }> }
}
const getEnv = async (hub: RunningHub): Promise<EnvView> => {
  const res = await fetch(`${hub.url}/api/env`, { headers: auth })
  expect(res.status).toBe(200)
  return (await res.json()) as EnvView
}
const until = async (check: () => Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 150; i += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('condition not met in 3 s')
}
const both = async (hub: RunningHub) => {
  await connectAgent(hub, 'alpha', { loadOne: 9, cpuCount: 4, availableGb: 8, totalGb: 32 })
  await connectAgent(hub, 'beta', { loadOne: 2, cpuCount: 4, availableGb: 16, totalGb: 32 })
  await until(async () => (await getEnv(hub)).machines.length === 2)
}

describe('GET /api/env', () => {
  // docketship#3293: the page names the owner from this view, so a stranger's page does not say "James".
  it('names the owner the process runs for, so the page strings read it', async () => {
    const hub = await startHub()
    const previous = setOwner({ login: 'ada', name: 'Ada' })
    try {
      expect((await getEnv(hub)).owner).toEqual({ login: 'ada', name: 'Ada' })
    } finally {
      setOwner(previous)
    }
  })

  it('marks a machine hot when its loadOne exceeds maxLoad (twice its 4 cores), and ok under it, with load per core and free memory', async () => {
    const hub = await startHub()
    await both(hub)
    const { machines } = await getEnv(hub)
    expect(machines.map((m) => [m.machine, m.state, m.loadOne, m.maxLoad, m.loadPerCore, m.freeMemoryPct])).toEqual([
      ['alpha', 'hot', 9, 8, 2.25, 25],
      ['beta', 'ok', 2, 8, 0.5, 50],
    ])
  })

  // docketship#3012: the hub admits on `cpuBusy` (#3005), so the env view carries it; a machine whose agent sent none reads null.
  it('carries each machine\'s cpuBusy when its agent reported one, and null when it did not', async () => {
    const hub = await startHub()
    await connectAgent(hub, 'alpha', { loadOne: 3.9, cpuCount: 4, availableGb: 8, totalGb: 32, cpuBusy: 0.18 })
    await connectAgent(hub, 'beta', { loadOne: 2, cpuCount: 4, availableGb: 16, totalGb: 32 })
    await until(async () => (await getEnv(hub)).machines.length === 2)
    const { machines } = await getEnv(hub)
    expect(machines.map((m) => [m.machine, m.loadPerCore, m.cpuBusy])).toEqual([
      ['alpha', 0.98, 0.18],
      ['beta', 0.5, null],
    ])
  })

  // The owner, 2026-11-25: a machine the hub knows whose agent left keeps a place in System health, as a down machine with the reason, instead of vanishing.
  it('lists a machine whose agent left as down, with how long since the hub heard it, and keeps it out of the load tiles', async () => {
    const hub = await startHub()
    await connectAgent(hub, 'alpha', { loadOne: 9, cpuCount: 4, availableGb: 8, totalGb: 32 }, [REPO])
    const beta = await connectAgent(hub, 'beta', { loadOne: 2, cpuCount: 4, availableGb: 16, totalGb: 32 }, [REPO])
    await until(async () => (await getEnv(hub)).machines.length === 2)
    expect((await getEnv(hub)).machinesDown).toEqual([])
    beta.terminate()
    await until(async () => (await getEnv(hub)).machines.length === 1)
    const view = await getEnv(hub)
    expect(view.machines.map((m) => m.machine)).toEqual(['alpha'])
    expect(view.machinesDown).toEqual([{ machine: 'beta', reason: 'agent not connected · last seen 0 min ago' }])
  })

  it('answers no machine before an agent has reported its load', async () => {
    const hub = await startHub()
    expect((await getEnv(hub)).machines).toEqual([])
  })

  it('counts slots from the machine cap and dashes the reserve (default 2, one number across machines) in open slots', async () => {
    const hub = await startHub({ maxThreads: 4 })
    await both(hub)
    const view = await getEnv(hub)
    expect(view.reserveSlots).toBe(2)
    expect(view.machines.map((m) => m.slots)).toEqual([{ total: 4, busy: 0, reserved: 2, waiting: 0 }, { total: 4, busy: 0, reserved: 0, waiting: 0 }])
    const saved = await fetch(`${hub.url}/api/limits:save`, { method: 'POST', headers: auth, body: JSON.stringify({ total: { reserveSlots: 5 } }) })
    expect(saved.status).toBe(200)
    await until(async () => (await getEnv(hub)).reserveSlots === 5)
    expect((await getEnv(hub)).machines.map((m) => m.slots)).toEqual([{ total: 4, busy: 0, reserved: 4, waiting: 0 }, { total: 4, busy: 0, reserved: 1, waiting: 0 }])
  })

  it('shows no slots for a machine with no maxThreads: it has load and free memory only (#2877)', async () => {
    const hub = await startHub({ maxThreads: null })
    await both(hub)
    expect((await getEnv(hub)).machines.map((m) => m.slots)).toEqual([null, null])
  })

  it('counts queued runs, open subagents, and threads with pendingBackgroundTasks as busy slots', async () => {
    const hub = await startHub({ maxThreads: 8 })
    const socket = await connectAgent(hub, 'alpha', { loadOne: 2, cpuCount: 4, availableGb: 16, totalGb: 32 }, [REPO])
    await until(async () => (await getEnv(hub)).machines.length === 1)
    const baseThread = (threadId: string, over: Record<string, unknown> = {}) => ({
      threadId, title: threadId, projectId: 'proj-1', createdAt: NOW, updatedAt: NOW, settledAt: null, archivedAt: null, deletedAt: null,
      branch: null, worktreePath: null, parentThreadId: null, runs: [], messages: [], openUserInput: null, subagents: [], modelSelection: null,
      ...over,
    })
    const threads = [
      // Plain running run -> busy (1)
      baseThread('t-running', { runs: [{ status: 'running', ordinal: 1, requestedAt: NOW, runId: 'r1' }] }),
      // Running run with a newer queued follow-up -> busy (2)
      baseThread('t-queued', { runs: [{ status: 'running', ordinal: 1, requestedAt: NOW, runId: 'r1' }, { status: 'queued', ordinal: 2, requestedAt: NOW, runId: 'r2' }] }),
      // Completed run waiting on local background task (e.g. t3_background_wait preflight) -> busy (3)
      baseThread('t-bg', { runs: [{ status: 'completed', ordinal: 1, requestedAt: NOW, runId: 'r1' }], pendingBackgroundTasks: 1 }),
      // Completed run with an active subagent -> busy (4)
      baseThread('t-sub', { runs: [{ status: 'completed', ordinal: 1, requestedAt: NOW, runId: 'r1' }], subagents: [{ status: 'running', childThreadId: 't-child' }] }),
      // Child subagent thread -> excluded so parent isn't double-counted
      baseThread('t-child', { relationshipToParent: 'subagent', parentThreadId: 't-sub', runs: [{ status: 'running', ordinal: 1, requestedAt: NOW, runId: 'r1' }] }),
      // Plain completed thread -> idle (not busy)
      baseThread('t-done', { runs: [{ status: 'completed', ordinal: 1, requestedAt: NOW, runId: 'r1' }] }),
      // Settled thread with background task -> excluded
      baseThread('t-settled', { settledAt: NOW, runs: [{ status: 'completed', ordinal: 1, requestedAt: NOW, runId: 'r1' }], pendingBackgroundTasks: 1 }),
    ]
    socket.send(JSON.stringify({ v: 1, kind: 'changes', seq: 2, threads, removedThreadIds: [] }))
    await until(async () => (await getEnv(hub)).machines[0]?.slots?.busy === 4)
    expect((await getEnv(hub)).machines[0]?.slots).toEqual({ total: 8, busy: 4, reserved: 2, waiting: 0 })
  })

  it('reads each chip against a 14-day normal: merges off at 12 today over a normal of 10, stories and epics learning without history', async () => {
    const merged = [...Array.from({ length: 12 }, () => daysAgo(0)), ...Array.from({ length: 14 }, (_, i) => Array.from({ length: 10 }, () => daysAgo(i + 1))).flat()]
    const hub = await startHub({ feeds: { mergedAt: merged } })
    const chips = (await getEnv(hub)).chips
    expect(chips.find((c) => c.id === 'merges')).toMatchObject({ state: 'off', deltaPct: 20, today: 12, normal: 10, day: '2026-11-10' })
    expect(chips.find((c) => c.id === 'stories')).toMatchObject({ state: 'learning', deltaPct: null })
    expect(chips.find((c) => c.id === 'epics')).toMatchObject({ state: 'learning', deltaPct: null })
  })

  // docketship#5327: the Moving rows read today so far, so a story closed this morning shows before 00:00 UTC.
  it('raises the Stories count when a story closes earlier today', async () => {
    const closedAt = (n: number, day: number): MirrorIssue => story(n, { state: 'closed', stateReason: 'completed', closedAt: daysAgo(day), labels: [{ name: 'story' }] })
    const before = await startHub({ issues: Array.from({ length: 8 }, (_, i) => closedAt(100 + i, i + 1)) })
    expect((await getEnv(before)).chips.find((c) => c.id === 'stories')).toMatchObject({ today: 0, day: '2026-11-10' })
    const after = await startHub({ issues: [...Array.from({ length: 8 }, (_, i) => closedAt(100 + i, i + 1)), closedAt(200, 0)] })
    expect((await getEnv(after)).chips.find((c) => c.id === 'stories')).toMatchObject({ today: 1, day: '2026-11-10' })
  })

  it('reads stories done per day from the issues closed as completed, and an epic closed counts as an epic', async () => {
    const closed = (n: number, day: number, labels: string[]): MirrorIssue => story(n, { state: 'closed', stateReason: 'completed', closedAt: daysAgo(day), labels: labels.map((name) => ({ name })) })
    const issues = [
      ...Array.from({ length: 8 }, (_, i) => closed(100 + i, i, ['story'])),
      closed(200, 0, ['epic']),
      story(201, { state: 'closed', stateReason: 'not_planned', closedAt: daysAgo(0) }),
    ]
    const hub = await startHub({ issues })
    const chips = (await getEnv(hub)).chips
    expect(chips.find((c) => c.id === 'stories')).toMatchObject({ state: 'ok', today: 1, normal: 1, day: '2026-11-10' })
    expect(chips.find((c) => c.id === 'epics')).toMatchObject({ state: 'learning', today: 1 })
  })

  it('shows a repo CI chip flagged only when its weekly median moved at least 10% and 1 minute: +3.1 min is off, 12 to 12.5 is not', async () => {
    const run = (repo: string, ago: number, minutes: number) => ({ repo, startedAt: daysAgo(ago), durationMs: minutes * MIN })
    const hub = await startHub({ feeds: { ciRuns: [run('acme/slow', 9, 14), run('acme/slow', 2, 17.1), run('acme/steady', 9, 12), run('acme/steady', 2, 12.5)] } })
    // James, 2026-11-11: every repo with runs in both weeks has a CI pill; `off` flags the one whose median moved enough.
    const ci = (await getEnv(hub)).ci as Array<{ repo: string; off?: boolean }>
    expect(ci.filter((c) => c.off).map((c) => c.repo)).toEqual(['acme/slow'])
    expect(ci.find((c) => c.repo === 'acme/slow')).toEqual({ repo: 'acme/slow', off: true, deltaMin: 3.1, lastWeekMin: 14, thisWeekMin: 17.1 })
  })

  // docketship#3489: the home's "Why isn't it live?" card compares the live build with develop's head; the hub answers that head from the mirror's branch heads, not from GitHub.
  describe('develop head (#3489)', () => {
    const SHA = '74b2e5a26c1d9f0e3a5b7c8d9e0f1a2b3c4d5e6f'
    it('answers develop\'s head sha for each served repo from the mirror, and makes no gh call', async () => {
      const calls: string[][] = []
      const gh = { run: async (args: readonly string[]) => { calls.push([...args]); return { stdout: '[]', stderr: '' } } }
      const hub = await startHub({ gh, branches: [{ name: 'main', sha: 'f'.repeat(40), checks: 'success' }, { name: 'develop', sha: SHA, checks: 'pending' }] })
      expect((await getEnv(hub)).develop).toEqual([{ repo: REPO, sha: SHA }])
      expect((await getEnv(hub)).develop).toEqual([{ repo: REPO, sha: SHA }])
      // The release-hold and pace feeds make their own reads; none of the calls reads develop's ref or commit.
      expect(calls.filter((args) => args.some((arg) => /branches\/develop|git\/refs?|commits\/develop|rev-parse/.test(arg)))).toEqual([])
    })

    it('leaves a repo out whose mirror holds no develop branch head yet', async () => {
      const hub = await startHub({})
      expect((await getEnv(hub)).develop).toEqual([])
      const withMain = await startHub({ branches: [{ name: 'main', sha: 'a'.repeat(40), checks: 'success' }] })
      expect((await getEnv(withMain)).develop).toEqual([])
    })
  })

  describe('feeds read through the hub gh (#2982)', () => {
    /** A fake `gh` that answers the two feed reads and records every call. */
    const fakeGh = (answers: { merged?: unknown[]; runs?: unknown[]; fail?: 'pr' | 'run' } = {}) => {
      const calls: string[][] = []
      return {
        calls,
        gh: {
          run: async (args: readonly string[]) => {
            calls.push([...args])
            if (args[0] === 'pr' && args[1] === 'list') {
              if (answers.fail === 'pr') throw new Error('gh: HTTP 502')
              return { stdout: JSON.stringify(answers.merged ?? []), stderr: '' }
            }
            if (args[0] === 'run' && args[1] === 'list') {
              if (answers.fail === 'run') throw new Error('gh: HTTP 502')
              return { stdout: JSON.stringify(answers.runs ?? []), stderr: '' }
            }
            return { stdout: '[]', stderr: '' }
          },
        },
      }
    }
    const merged15 = [...Array.from({ length: 12 }, () => ({ mergedAt: daysAgo(0) })), ...Array.from({ length: 14 }, (_, i) => Array.from({ length: 10 }, () => ({ mergedAt: daysAgo(i + 1) }))).flat()]
    const wfRun = (ago: number, minutes: number, over: Record<string, unknown> = {}) => ({ startedAt: daysAgo(ago), updatedAt: new Date(Date.parse(daysAgo(ago)) + minutes * MIN).toISOString(), status: 'completed', conclusion: 'success', ...over })

    it('reads merge times of the default branch with gh pr list: 12 today over 10 a day reads off, +20%', async () => {
      const fake = fakeGh({ merged: merged15 })
      const hub = await startHub({ gh: fake.gh })
      expect((await getEnv(hub)).chips.find((c) => c.id === 'merges')).toMatchObject({ state: 'off', deltaPct: 20, today: 12, normal: 10, day: '2026-11-10' })
      const read = fake.calls.find((args) => args[0] === 'pr' && args[1] === 'list') ?? []
      expect(read).toEqual(expect.arrayContaining(['--repo', REPO, '--state', 'merged', '--base', 'develop']))
      expect(read.join(' ')).toContain('mergedAt')
    })

    it('reads default-branch run times with gh run list: a 14-minute median last week and 17.1 this week shows +3.1', async () => {
      const fake = fakeGh({ runs: [wfRun(9, 14), wfRun(10, 14), wfRun(2, 17.1), wfRun(3, 17.1)] })
      const hub = await startHub({ gh: fake.gh })
      expect((await getEnv(hub)).ci).toEqual([{ repo: REPO, off: true, deltaMin: 3.1, lastWeekMin: 14, thisWeekMin: 17.1 }])
      const read = fake.calls.find((args) => args[0] === 'run' && args[1] === 'list') ?? []
      expect(read).toEqual(expect.arrayContaining(['--repo', REPO, '--branch', 'develop']))
    })

    it('counts only completed successful runs: a run still going and a failure that stopped early do not pull the median', async () => {
      const fake = fakeGh({ runs: [wfRun(9, 14), wfRun(2, 17.1), wfRun(2, 1, { conclusion: 'failure' }), wfRun(2, 1, { status: 'in_progress', conclusion: '' }), wfRun(2, 1, { conclusion: 'cancelled' })] })
      const hub = await startHub({ gh: fake.gh })
      expect((await getEnv(hub)).ci).toEqual([{ repo: REPO, off: true, deltaMin: 3.1, lastWeekMin: 14, thisWeekMin: 17.1 }])
    })

    it('reads each repo once per window: two requests make one pr list and one run list', async () => {
      const fake = fakeGh({ merged: merged15, runs: [wfRun(9, 14), wfRun(2, 17.1)] })
      const hub = await startHub({ gh: fake.gh })
      await getEnv(hub)
      await getEnv(hub)
      expect(fake.calls.filter((args) => args[0] === 'pr' && args[1] === 'list')).toHaveLength(1)
      expect(fake.calls.filter((args) => args[0] === 'run' && args[1] === 'list')).toHaveLength(1)
    })

    it('answers 200 with the merges chip learning and no CI chip when gh fails', async () => {
      const fake = fakeGh({ fail: 'pr' })
      const hub = await startHub({ gh: fake.gh })
      const view = await getEnv(hub)
      expect(view.chips.find((c) => c.id === 'merges')).toMatchObject({ state: 'learning', deltaPct: null })
      expect(view.ci).toEqual([])
    })

    it('reads no repo whose default branch the mirror does not know yet', async () => {
      const fake = fakeGh({ merged: merged15, runs: [wfRun(9, 14), wfRun(2, 17.1)] })
      const hub = await startHub({ gh: fake.gh, defaultBranch: null })
      const view = await getEnv(hub)
      expect(view.chips.find((c) => c.id === 'merges')).toMatchObject({ state: 'learning' })
      expect(view.ci).toEqual([])
      expect(fake.calls.filter((args) => (args[0] === 'pr' || args[0] === 'run') && args[1] === 'list')).toEqual([])
    })
  })

  // docketship#5083: the 14-day daily series /v2's By repo sparklines and Moving chart draw (reqts/home-hierarchy.md, "Data the hub does not have yet").
  describe('14-day series (#5083)', () => {
    const closedStory = (n: number, day: number): MirrorIssue => story(n, { state: 'closed', stateReason: 'completed', closedAt: daysAgo(day), labels: [{ name: 'story' }] })

    it('answers 14 UTC days oldest first ending on the judged day, with each repo\'s PRs landed and stories closed per day', async () => {
      const issues = [closedStory(101, 1), closedStory(102, 1), closedStory(103, 3), closedStory(104, 14), closedStory(105, 20)]
      const mergedByRepo = [
        ...Array.from({ length: 3 }, () => ({ repo: REPO, at: daysAgo(1) })), { repo: REPO, at: daysAgo(2) }, { repo: REPO, at: daysAgo(14) },
        { repo: 'acme/other', at: daysAgo(1) }, { repo: 'acme/other', at: daysAgo(5) },
      ]
      const hub = await startHub({ issues, feeds: { mergedByRepo } })
      const { series } = await getEnv(hub)
      expect(series.days).toHaveLength(14)
      expect(series.days[13]).toBe('2026-11-09')
      expect(series.days[0]).toBe('2026-10-27')
      const app = series.repos.find((r) => r.repo === REPO)
      expect(app?.prs).toHaveLength(14)
      expect(app?.prs.slice(-2)).toEqual([1, 3])
      expect(app?.prs[0]).toBe(1)
      expect(app?.issues).toHaveLength(14)
      expect(app?.issues[13]).toBe(2)
      expect(app?.issues[11]).toBe(1)
      expect(app?.issues[0]).toBe(1)
      expect(series.repos.find((r) => r.repo === 'acme/other')?.prs[13]).toBe(1)
      expect(series.repos.find((r) => r.repo === 'acme/other')?.prs[9]).toBe(1)
    })

    it('counts a story closed as not planned, an epic and today\'s part day in no day', async () => {
      const issues = [
        story(110, { state: 'closed', stateReason: 'not_planned', closedAt: daysAgo(1), labels: [{ name: 'story' }] }),
        story(111, { state: 'closed', stateReason: 'completed', closedAt: daysAgo(1), labels: [{ name: 'epic' }] }),
        story(112, { state: 'closed', stateReason: 'completed', closedAt: daysAgo(0), labels: [{ name: 'story' }] }),
      ]
      const hub = await startHub({ issues, feeds: { mergedByRepo: [{ repo: REPO, at: daysAgo(0) }] } })
      const app = (await getEnv(hub)).series.repos.find((r) => r.repo === REPO)
      expect(app?.issues.every((n) => n === 0)).toBe(true)
      expect(app?.prs.every((n) => n === 0)).toBe(true)
    })

    it('reads each repo\'s merge days from the same gh pr list the merges chip reads', async () => {
      const calls: string[][] = []
      const gh = {
        run: async (args: readonly string[]) => {
          calls.push([...args])
          if (args[0] === 'pr' && args[1] === 'list') return { stdout: JSON.stringify([{ mergedAt: daysAgo(1) }, { mergedAt: daysAgo(1) }, { mergedAt: daysAgo(4) }]), stderr: '' }
          return { stdout: '[]', stderr: '' }
        },
      }
      const hub = await startHub({ gh })
      const app = (await getEnv(hub)).series.repos.find((r) => r.repo === REPO)
      expect(app?.prs[13]).toBe(2)
      expect(app?.prs[10]).toBe(1)
      expect(calls.filter((c) => c[0] === 'pr' && c[1] === 'list')).toHaveLength(1)
    })

    it('narrows to the repos the chosen filter names', async () => {
      const hub = await startHub({ feeds: { mergedByRepo: [{ repo: REPO, at: daysAgo(1) }, { repo: 'acme/other', at: daysAgo(1) }] } })
      const res = await fetch(`${hub.url}/api/env?repos=acme/other`, { headers: auth })
      const view = (await res.json()) as EnvView
      expect(view.series.repos.map((r) => r.repo)).toEqual(['acme/other'])
    })

    it('answers an empty repo list and 14 days when nothing landed or closed', async () => {
      const hub = await startHub({ issues: [] })
      const { series } = await getEnv(hub)
      expect(series.days).toHaveLength(14)
      expect(series.repos.every((r) => r.prs.every((n) => n === 0) && r.issues.every((n) => n === 0))).toBe(true)
    })
  })

  describe('work left (#2955)', () => {
    /** 16 stories done as completed over days 1 to 8 (2 per day), 8 of them under epic 1, plus the open stories each case adds. */
    const paced = [...Array.from({ length: 8 }, (_, i) => under(500 + i, 1, 'done', i + 1)), ...Array.from({ length: 8 }, (_, i) => under(520 + i, 1, 'done', i + 1))]
    const growth = [closedEpic(20, 5, 10), closedEpic(21, 4, 6), closedEpic(22, 10, 12)]

    it('answers days left from open stories in James-written epics, the median growth of 3 closed epics, and the stories done per day: 8 × 1.5 ÷ 2 = 6', async () => {
      const issues = [epicIssue(1), ...paced, ...Array.from({ length: 8 }, (_, i) => under(10 + i, 1, 'open')), epicIssue(2, { labels: [{ name: 'epic' }, { name: 'self-heal' }] }), ...Array.from({ length: 5 }, (_, i) => under(40 + i, 2, 'open')), ...growth.flatMap((g) => g.issues)]
      const hub = await startHub({ issues, phaseRows: growth.map((g) => g.row) })
      expect((await getEnv(hub)).workLeft).toMatchObject({ days: 6, estimate: false, addEpicBy: '2026-11-16', epics: [{ epic: 'acme/app#1', title: 'EPIC: epic 1', days: 6 }] })
    })

    // The owner's repo choice (2026-11-13): `?repos=` narrows the repo-bound numbers; the repo name compares in any case.
    describe('?repos= narrows the repo-bound numbers', () => {
      const issues = [epicIssue(1), ...paced, ...Array.from({ length: 8 }, (_, i) => under(10 + i, 1, 'open')), ...growth.flatMap((g) => g.issues)]
      const getFiltered = async (hub: RunningHub, repos: string): Promise<EnvView> => {
        const res = await fetch(`${hub.url}/api/env?repos=${encodeURIComponent(repos)}`, { headers: auth })
        expect(res.status).toBe(200)
        return (await res.json()) as EnvView
      }

      it('keeps the numbers when the list names the repo (any case), and answers no work, no pace and no CI chip for a list that leaves it out', async () => {
        const hub = await startHub({ issues, phaseRows: growth.map((g) => g.row), feeds: { ciRuns: [{ repo: REPO, startedAt: daysAgo(9), durationMs: 14 * MIN }, { repo: REPO, startedAt: daysAgo(2), durationMs: 17.1 * MIN }] } })
        const named = await getFiltered(hub, 'ACME/App,other/repo')
        expect(named.workLeft).toMatchObject({ days: 6, epics: [{ epic: 'acme/app#1' }] })
        expect(named.ci.map((c) => c.repo)).toEqual([REPO])
        const left = await getFiltered(hub, 'other/repo')
        expect(left.workLeft).toMatchObject({ days: null, epics: [] })
        expect(left.chips.find((c) => c.id === 'stories')).toMatchObject({ state: 'learning' })
        expect(left.ci).toEqual([])
        expect((await getFiltered(hub, '')).workLeft.epics).toEqual([])
        expect((await getEnv(hub)).workLeft.days).toBe(6)
      })
    })

    it('leaves out an epic a bot filed with only the epic label, and counts the one a person filed (#3025)', async () => {
      // A record's `ext` carries the picker fields the mirror does not model; the schema takes it whole or not at all.
      const ext = (author: { login: string; isBot: boolean }): Record<string, unknown> => ({ prs: [], blockedBy: { total: 0, nodes: [] }, author })
      const bot = ext({ login: 'docketship[bot]', isBot: true })
      const person = ext({ login: 'example-owner', isBot: false })
      const issues = [epicIssue(1, { ext: person }), ...paced, ...Array.from({ length: 8 }, (_, i) => under(10 + i, 1, 'open')), epicIssue(2, { ext: bot }), ...Array.from({ length: 5 }, (_, i) => under(40 + i, 2, 'open')), ...growth.flatMap((g) => g.issues)]
      const hub = await startHub({ issues, phaseRows: growth.map((g) => g.row) })
      expect((await getEnv(hub)).workLeft).toMatchObject({ days: 6, estimate: false, addEpicBy: '2026-11-16', epics: [{ epic: 'acme/app#1', title: 'EPIC: epic 1', days: 6 }] })
    })

    it('reads estimate with factor 1 until 3 epics have closed with a Build record: 8 ÷ 2 = 4', async () => {
      const issues = [epicIssue(1), ...paced, ...Array.from({ length: 8 }, (_, i) => under(10 + i, 1, 'open')), ...growth.slice(0, 2).flatMap((g) => g.issues)]
      const hub = await startHub({ issues, phaseRows: growth.slice(0, 2).map((g) => g.row) })
      expect((await getEnv(hub)).workLeft).toMatchObject({ days: 4, estimate: true })
    })

    it('answers no number, and no date, when no story was done in the last days', async () => {
      const hub = await startHub({ issues: [epicIssue(1), ...Array.from({ length: 8 }, (_, i) => under(10 + i, 1, 'open'))] })
      expect((await getEnv(hub)).workLeft).toMatchObject({ days: null, estimate: true, addEpicBy: null, epics: [] })
    })

    it('counts the open issues outside every epic per repo (reqts/adopt-orphan-issues.md): an issue with no parent, but not a bug, a standing issue or an epic child, and `open` keeps its meaning', async () => {
      const orphan = (number: number, labels: string[]): MirrorIssue => story(number, { parent: null, labels: labels.map((name) => ({ name })) })
      const issues = [epicIssue(1), ...Array.from({ length: 3 }, (_, i) => under(10 + i, 1, 'open')), orphan(30, ['story']), orphan(31, ['story', 'on-hold']), orphan(32, ['bug']), orphan(33, ['standing'])]
      const hub = await startHub({ issues })
      expect((await getEnv(hub)).workLeft.repos).toMatchObject([{ repo: REPO, open: 3, outside: 2 }])
    })

    it('leaves an epic with no open stories out of the per-epic list, so it never shows as a 0 d line', async () => {
      const issues = [epicIssue(1), epicIssue(2), ...paced, ...Array.from({ length: 8 }, (_, i) => under(10 + i, 1, 'open'))]
      const hub = await startHub({ issues })
      expect((await getEnv(hub)).workLeft.epics.map((e) => e.epic)).toEqual(['acme/app#1'])
    })

    it('splits days across epics in the stored priority order: epic 2 first (4 stories, day 2), then epic 1 (8 more, day 6)', async () => {
      const issues = [epicIssue(1), epicIssue(2), ...paced, ...Array.from({ length: 8 }, (_, i) => under(10 + i, 1, 'open')), ...Array.from({ length: 4 }, (_, i) => under(40 + i, 2, 'open'))]
      const hub = await startHub({ issues })
      const put = await fetch(`${hub.url}/api/order/${encodeURIComponent(REPO)}`, { method: 'PUT', headers: auth, body: JSON.stringify({ version: 0, epics: [{ epic: 'acme/app#2', stories: [] }, { epic: 'acme/app#1', stories: [] }] }) })
      expect(put.status).toBe(200)
      await until(async () => (await getEnv(hub)).workLeft.epics[0]?.epic === 'acme/app#2')
      expect((await getEnv(hub)).workLeft.epics).toMatchObject([{ epic: 'acme/app#2', title: 'EPIC: epic 2', days: 2 }, { epic: 'acme/app#1', title: 'EPIC: epic 1', days: 6 }])
    })
  })
})

// docketship#2984: a tap on an orange pace chip starts an Ask-why thread. The chip has no row, so the verb is `POST /api/env:ask-why` with the brief; the thread runs in the docketship checkout on the default machine.
describe('POST /api/env:ask-why', () => {
  const SELF = 'docketship/docketship'
  const BRIEF = 'Merges per day changed by -30% on 2026-11-09: 7 against a 14-day median of 10. Find what changed and report back.'
  const askWhy = (hub: RunningHub, body: unknown): Promise<Response> => fetch(`${hub.url}/api/env:ask-why`, { method: 'POST', headers: auth, body: JSON.stringify(body) })

  it('sends a launch to the default machine whose first message is the brief, and answers the thread id', async () => {
    const r = await rig({ repos: [SELF, 'acme/app'] })
    const res = await askWhy(r.hub, { brief: BRIEF })
    expect(res.status).toBe(200)
    const [sent] = r.machines.beta?.launches ?? []
    expect(r.machines.beta?.launches).toHaveLength(1)
    expect(sent?.brief).toBe(BRIEF)
    expect(sent).toMatchObject({ kind: 'launch', worktree: { strategy: 'new', prepare: { repo: SELF, branchPrefix: 'ask-why' } } })
    expect(await res.json()).toEqual({ threadId: expect.stringMatching(/^thr-new-/) as string, threadUrl: expect.stringMatching(/^t3code:\/\/threads\/env-beta\/thr-new-/) as string })
  })

  // docketship#5321: the page links the thread the launch started, so the answer names the T3 environment of the machine that ran it (`t3code://threads/<environment id>/<thread id>`, as a row's `threadUrl`).
  it('answers a threadUrl that names the launching machine\'s T3 environment and the thread (docketship#5321)', async () => {
    const r = await rig({ repos: [SELF], defaultMachine: 'venus' })
    const res = await askWhy(r.hub, { brief: BRIEF })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { threadId: string; threadUrl: string }
    expect(r.machines.venus?.launches).toHaveLength(1)
    expect(body.threadUrl).toBe(`t3code://threads/env-venus/${body.threadId}`)
  })

  // docketship#5321: the agent sends its first progress message once the worktree is ready, so the first wait covers T3's shell reads and the git work before it. A launch waits 90 s per step; every other command keeps 10 s.
  describe('the hub\'s wait for the launch reply (docketship#5321)', () => {
    /** A hub whose command waits run on a clock only the test moves; `delays` lists each wait the hub armed. */
    const clocked = async (over: Record<string, unknown> = {}) => {
      const clock = fakeClock(0)
      const delays: number[] = []
      const r = await rig({ repos: [SELF], hubOver: { agentClock: { setTimeout: (fn: () => void, delay: number) => { delays.push(delay); return clock.setTimeout(fn, delay) } }, ...over } })
      let release: () => void = () => undefined
      const gate = new Promise<void>((resolve) => { release = resolve })
      r.machines.beta!.answer = async (command, n) => { await gate; return { threadId: command.threadId ?? `thr-new-${n}` } }
      return { r, clock, delays, release }
    }

    it('answers the thread id when the agent replies after the command wait and inside the launch wait', async () => {
      const { r, clock, release } = await clocked({ agentTimeoutMs: 100, agentLaunchTimeoutMs: 900 })
      const press = askWhy(r.hub, { brief: BRIEF })
      await vi.waitFor(() => { expect(r.machines.beta?.launches).toHaveLength(1) }, { timeout: 10_000, interval: 5 })
      clock.advance(500)
      release()
      const res = await press
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ threadId: expect.stringMatching(/^thr-new-/) as string })
    })

    it('answers 408 when the agent has not replied by the end of the launch wait', async () => {
      const { r, clock } = await clocked({ agentTimeoutMs: 100, agentLaunchTimeoutMs: 900 })
      const press = askWhy(r.hub, { brief: BRIEF })
      await vi.waitFor(() => { expect(r.machines.beta?.launches).toHaveLength(1) }, { timeout: 10_000, interval: 5 })
      clock.advance(901)
      expect((await press).status).toBe(408)
    })

    it('waits 90 s for a launch by default, and 10 s stays the wait of every other command', async () => {
      const { r, delays, release } = await clocked()
      const press = askWhy(r.hub, { brief: BRIEF })
      await vi.waitFor(() => { expect(r.machines.beta?.launches).toHaveLength(1) }, { timeout: 10_000, interval: 5 })
      expect(delays).toEqual([90_000])
      release()
      expect((await press).status).toBe(200)
      expect(DEFAULT_COMMAND_TIMEOUT_MS).toBe(10_000)
    })
  })

  // docketship#5038: a click on a home item with no thread posts `itemBrief` here; a panel's Discuss button posts `panelBrief`. The thread's first message is the brief whole, so it names the item and its values.
  it('starts a thread whose first message names the item and its current values (docketship#5038)', async () => {
    const r = await rig({ repos: [SELF] })
    const brief = itemBrief('Alpha-2', 'Hot 3.4/core · 99% CPU', '2026-12-01T09:30:00.000Z')
    const res = await askWhy(r.hub, { brief })
    expect(res.status).toBe(200)
    const [sent] = r.machines.beta?.launches ?? []
    expect(sent?.brief).toBe(brief)
    expect(sent?.brief?.split('\n')[0]).toBe('Alpha-2: Hot 3.4/core · 99% CPU')
    expect(sent).toMatchObject({ kind: 'launch', worktree: { prepare: { repo: SELF, branchPrefix: 'ask-why' } } })
  })

  it('starts a thread for a panel whose first message carries every value the panel showed (docketship#5038)', async () => {
    const r = await rig({ repos: [SELF] })
    const shown = 'Alpha Hot 2.3/core · 18% CPU · 25% mem free Beta OK 0.5/core · 50% mem free'
    const brief = panelBrief('System health', shown, '2026-12-01T09:30:00.000Z')
    expect((await askWhy(r.hub, { brief })).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.brief).toContain(shown)
  })

  it('answers 400 to a body with no brief and sends nothing', async () => {
    const r = await rig({ repos: [SELF] })
    expect((await askWhy(r.hub, {})).status).toBe(400)
    expect((await askWhy(r.hub, { brief: '   ' })).status).toBe(400)
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('answers 403 and sends nothing when the hub is read-only', async () => {
    const r = await rig({ allowCommands: false, repos: [SELF] })
    expect((await askWhy(r.hub, { brief: BRIEF })).status).toBe(403)
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('answers 409 when the hub does not serve the docketship repo', async () => {
    const r = await rig()
    const res = await askWhy(r.hub, { brief: BRIEF })
    expect(res.status).toBe(409)
    expect(r.machines.beta?.launches).toEqual([])
  })
})
