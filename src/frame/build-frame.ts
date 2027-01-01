// FRAME-2 (#1468): the wall frame cannot call the bridge (it listens on 127.0.0.1), so `buildFrame()` turns the hub's `/api/rows` and
// `/api/system/activity` bodies into the one small payload the frame polls (agent-health-frame-dashboard.md on branch t3/agent-health-frame-dashboard, not on develop, "Payload"). It is a function of
// fetched JSON: the listener, the 15 s poll and the fetches belong to FRAME-3 (#1469). The payload carries counts, `owner/repo#N` refs and
// minutes. #3322: the one copy of a row's title is `home.needs.top` (three titles and their repos), which `src/frame/home.ts` builds; the listener
// sends the payload only to a request that holds the kiosk credential. The payload copies no question, detail or message field from a row.
// The payload's type is `FrameSchema` in packages/contracts/src/frame.ts.
import { FRAME_RUNWAY_MAX_POINTS, type Frame as ContractFrame } from '@docketship/contracts'
import type { BusyWork } from '../core/model.js'
import type { PageHealth, PageRow } from '../core/page-rows-types.js'
import { LOCAL_ENVIRONMENT_LABEL } from '../t3/environments.js'
import { displayNames } from '../core/runway-view.js'
import { environmentIdOf } from './environment-id.js'
import { paceOf } from './pace.js'
import { problemsOf, type ThreadProblemInput } from './problems.js'
import { NO_TOKENS, type FrameTokens } from '../tokens/outlook.js'
import type { FrameSupply } from './supply.js'

export type Frame = ContractFrame

type FrameEnvironment = Frame['environments'][number]
type FrameCounts = FrameEnvironment['counts']
type FrameState = keyof FrameCounts
type FrameThread = FrameEnvironment['threads'][number]
type FrameIncident = Frame['incidents'][number]

export interface FrameSources {
  now: Date
  /** The name of the machine the bridge runs on; the bridge calls it `This machine` in `threadMachine`. */
  localLabel: string
  rows: {
    rows: Array<Pick<PageRow, 'key' | 'state' | 'threadMachine' | 'launchEnvironmentId' | 'threadStartedAt' | 'blockedBy' | 'kind' | 'closes' | 'repo' | 'title' | 'updatedAt' | 'presentation' | 'threadUrl'>>
    health: Pick<PageHealth, 'unreachable' | 'environmentLabels' | 'asOf'>
  }
  activity: { machines: Array<{ host: string; points: Array<{ t: number; running: number }> }> }
  /** FRAME-10 (#1724): the close times of the stories `/api/frame/closes` lists; absent or null leaves `pace` null. */
  closes?: Array<{ closedAt: string }> | null
  /** Stories per day to measure against. Default 45. */
  paceTarget?: number
  /** Local minus UTC in minutes, for the day boundary. Default 0. */
  tzOffsetMin?: number
  /** FRAME-11 (#1725): the `/api/frame/supply` body, or absent/null when that fetch failed. */
  supply?: FrameSupply | null
  /** FRAME-14 (#1728): the `/api/frame/tokens` body, or absent/null when that fetch failed. */
  tokens?: FrameTokens | null
  /** FRAME-16 (#1730): the `limits` of the hub's `/api/limits/usage`, or absent/null when that fetch failed. */
  limits?: { machine?: { autostartPausedAt?: string }; total?: { autostartPausedAt?: string } } | null
  /** docketship#3517: the `limits.machine` of `/api/limits/usage?machine=<name>` for each other machine, keyed by the hub's machine name. A machine whose read failed is absent. */
  machineLimits?: Record<string, { autostartPausedAt?: string }>
  /** #3322: the home summaries `homeOf()` computed, or absent/null when the hub's `/api/env` was not read. */
  home?: Frame['home']
  /** #3326: the hub's `GET /api/runway?series=24h` body, or absent/null when that fetch failed. */
  runway?: RunwayBody | null
  /** reqts/frame-summary-screen.md: the picker home's cards `boardOf()` computed, or absent/null when the hub's `/api/env` was not read. */
  board?: Frame['board']
}

/** The parts of the hub's `GET /api/runway` body the frame reads (`RunwayResponse`): the accounts and each account key's 24 h series of `[epoch ms, 7-day used percent]`. */
export interface RunwayBody {
  accounts: Array<{ key: string; label: string; kind: string }>
  series: Record<string, Array<[number, number]>>
}

/** #3326: the 7-day headroom of each Claude account that has a series, at most 288 points each, the newest kept. Headroom is 100 minus the used percent, clamped to 0..100. #3876: each account carries the name its board Runway row shows (`Team 1`, not the hub's `Team account 1`), so the page joins a row to its series by name. */
function runwayOf(body: RunwayBody): NonNullable<Frame['runway']> {
  const names = displayNames(body.accounts)
  const accounts: NonNullable<Frame['runway']>['accounts'] = []
  for (const account of body.accounts) {
    const points = account.kind === 'claude-subscription' ? body.series[account.key] : undefined
    if (points === undefined || points.length === 0) continue
    accounts.push({ label: names.get(account.key) ?? account.label, series: points.slice(-FRAME_RUNWAY_MAX_POINTS).map(([t, used]): [number, number] => [t, Math.min(100, Math.max(0, Math.round(100 - used)))]) })
  }
  return { accounts }
}

/** FRAME-10 (#1724): stories closed per day the frame measures against, unless `--pace-target` says otherwise. */
export const DEFAULT_PACE_TARGET = 45
const MINUTE_MS = 60_000
const BUCKET_MS = 5 * MINUTE_MS
const BUCKETS = 288
const MAX_THREADS_PER_ENVIRONMENT = 50
const MAX_INCIDENTS = 5
/** FRAME-8 (#1722): a failed launch older than this no longer counts as a failure or an incident. */
const FAILURE_WINDOW_MS = 6 * 60 * 60_000
/** Most urgent first, for the thread list. */
const STATE_ORDER: readonly FrameState[] = ['failed', 'stalled', 'waiting', 'blocked', 'working', 'idle']

export { environmentIdOf }

const refOf = (key: string): string => key.replace(/^[a-z]+:/, '')

const minutesSince = (iso: string, now: Date): number | null => {
  const at = Date.parse(iso)
  return Number.isNaN(at) ? null : Math.max(0, Math.floor((now.getTime() - at) / MINUTE_MS))
}

function workStateOf(work: BusyWork, blocked: boolean): FrameState {
  switch (work.kind) {
    case 'working':
    case 'delegating':
      return 'working'
    case 'asking':
      return 'waiting'
    case 'stalled':
      return 'stalled'
    case 'failed':
      return 'failed'
    case 'ended':
    case 'starting':
      return blocked ? 'blocked' : 'idle'
  }
}

/** The frame state of a row with a thread, or null for a row the frame does not count (an idle row with no thread). */
function frameStateOf(row: Pick<PageRow, 'state' | 'threadMachine' | 'blockedBy'>): FrameState | null {
  // docketship#4829: a row blocked only by an issue GitHub does not list holds no ref.
  const blocked = row.blockedBy.length > 0 || row.state.facts.kind === 'blocked'
  if (row.state.kind === 'idle') return row.threadMachine === null ? null : blocked ? 'blocked' : 'idle'
  return workStateOf(row.state.work, blocked)
}

function timesOf(work: BusyWork | null, threadStartedAt: string | null, now: Date): { ageMin: number | null; lastActivityMin: number | null } {
  if (work === null) return { ageMin: null, lastActivityMin: null }
  switch (work.kind) {
    case 'working':
    case 'delegating':
      return { ageMin: threadStartedAt === null ? null : minutesSince(threadStartedAt, now), lastActivityMin: minutesSince(work.lastActivityAt, now) }
    case 'stalled':
    case 'starting':
      return { ageMin: minutesSince(work.since, now), lastActivityMin: null }
    case 'failed':
      return { ageMin: minutesSince(work.at, now), lastActivityMin: null }
    default:
      return { ageMin: null, lastActivityMin: null }
  }
}

function seriesOf(hosts: Array<{ points: Array<{ t: number; running: number }> }>, now: Date): Array<[number, number | null]> {
  const end = Math.floor(now.getTime() / BUCKET_MS) * BUCKET_MS
  const start = end - (BUCKETS - 1) * BUCKET_MS
  const peaks = new Array<number | null>(BUCKETS).fill(null)
  for (const { points } of hosts) {
    for (const { t, running } of points) {
      if (t < start || t > now.getTime()) continue
      const i = Math.floor((t - start) / BUCKET_MS)
      peaks[i] = Math.max(peaks[i] ?? 0, running)
    }
  }
  return peaks.map((peak, i): [number, number | null] => [start + i * BUCKET_MS, peak])
}

/** docketship#3517: every machine's pause time by environment id; the frame machine's comes from the hub's own usage body, the others from their named reads. */
function machinePauses(localId: string, own: { autostartPausedAt?: string } | undefined, others: Record<string, { autostartPausedAt?: string }> = {}): Record<string, string | null> {
  const machines: Record<string, string | null> = { [localId]: own?.autostartPausedAt ?? null }
  for (const [name, block] of Object.entries(others)) {
    const id = environmentIdOf(name)
    if (id !== localId) machines[id] = block.autostartPausedAt ?? null
  }
  return machines
}

const emptyCounts = (): FrameCounts => ({ working: 0, waiting: 0, blocked: 0, failed: 0, stalled: 0, idle: 0 })

export function buildFrame(sources: FrameSources): Frame {
  const { now, localLabel, rows, activity, supply, tokens } = sources
  const localId = environmentIdOf(localLabel)
  const labels = new Map<string, string>([[localId, localLabel]])
  const nameEnvironment = (id: string, label: string): void => {
    if (!labels.has(id)) labels.set(id, label)
  }
  /** Labels only a launch names (a failed row has no thread); they name their environment after every thread, health and activity label has had its turn. */
  const launchOnly = new Set<string>()

  const counts = new Map<string, FrameCounts>()
  const threads = new Map<string, FrameThread[]>()
  const failures: FrameIncident[] = []
  const threadProblems: ThreadProblemInput[] = []
  for (const row of rows.rows) {
    const state = frameStateOf(row)
    if (state === null) continue
    if (row.state.kind === 'busy' && row.state.work.kind === 'failed') {
      const failedAt = Date.parse(row.state.work.at)
      if (!Number.isNaN(failedAt) && now.getTime() - failedAt > FAILURE_WINDOW_MS) continue
    }
    let envId = localId
    if (row.threadMachine !== null && row.threadMachine !== LOCAL_ENVIRONMENT_LABEL) {
      envId = environmentIdOf(row.threadMachine)
      nameEnvironment(envId, row.threadMachine)
    } else if (row.threadMachine === null && row.launchEnvironmentId !== null) {
      // A config id that differs from its label (`m2`, `Mini`) must file under the label's id, where the machine's thread rows already are.
      const launchLabel = rows.health.environmentLabels[row.launchEnvironmentId] ?? row.launchEnvironmentId
      envId = environmentIdOf(launchLabel)
      launchOnly.add(launchLabel)
    } else {
      nameEnvironment(envId, localLabel)
    }
    const work = row.state.kind === 'busy' ? row.state.work : null
    const tally = counts.get(envId) ?? emptyCounts()
    tally[state]++
    counts.set(envId, tally)
    const list = threads.get(envId) ?? []
    const times = timesOf(work, row.threadStartedAt, now)
    list.push({ ref: refOf(row.key), state, ...times, stalled: state === 'stalled' })
    threadProblems.push({ ref: refOf(row.key), envId, state, ageMin: times.ageMin, ...(work?.kind === 'failed' && typeof work.launch?.threadId === 'string' ? { launchId: work.launch.threadId } : {}) })
    threads.set(envId, list)
    if (work?.kind === 'failed') {
      const t = Date.parse(work.at)
      if (!Number.isNaN(t)) failures.push({ t, envId, ref: refOf(row.key), kind: work.why })
    }
  }

  const unreachable = new Set<string>()
  for (const { id, label } of rows.health.unreachable) {
    const envId = environmentIdOf(label)
    unreachable.add(envId)
    unreachable.add(environmentIdOf(id))
    nameEnvironment(envId, label)
  }

  const hostsByEnvironment = new Map<string, typeof activity.machines>()
  for (const machine of activity.machines) {
    const envId = environmentIdOf(machine.host)
    nameEnvironment(envId, (machine.host.split('.')[0] ?? machine.host).replace(/-\d+$/, ''))
    hostsByEnvironment.set(envId, [...(hostsByEnvironment.get(envId) ?? []), machine])
  }

  for (const label of launchOnly) nameEnvironment(environmentIdOf(label), label)

  const environments = [...labels.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, label]): FrameEnvironment => ({
      id,
      label,
      reachable: !unreachable.has(id),
      counts: counts.get(id) ?? emptyCounts(),
      series: seriesOf(hostsByEnvironment.get(id) ?? [], now),
      threads: (threads.get(id) ?? [])
        .sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || a.ref.localeCompare(b.ref))
        .slice(0, MAX_THREADS_PER_ENVIRONMENT),
    }))

  return { asOf: now.toISOString(), environments, incidents: failures.sort((a, b) => b.t - a.t).slice(0, MAX_INCIDENTS),
    health: { bridgeAsOf: rows.health.asOf },
    pace: sources.closes == null ? null : paceOf(sources.closes, sources.paceTarget ?? DEFAULT_PACE_TARGET, now, sources.tzOffsetMin ?? 0),
    problems: problemsOf({ rows: rows.rows, threads: threadProblems, now }),
    supply: supply == null ? null : { ...supply, ...(tokens ?? NO_TOKENS) },
    home: sources.home ?? null,
    runway: sources.runway == null ? null : runwayOf(sources.runway),
    board: sources.board ?? null,
    autostart: sources.limits == null ? null : { localEnvId: localId, machineSince: sources.limits.machine?.autostartPausedAt ?? null, totalSince: sources.limits.total?.autostartPausedAt ?? null, machines: machinePauses(localId, sources.limits.machine, sources.machineLimits) },
  }
}
