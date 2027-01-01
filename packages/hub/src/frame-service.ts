// #2364: the wall frame's reads and its one write, as Feathers services with the bridge's response shapes. `frame` answers `supply`, `tokens` and `closes`; `limits` answers `usage`
// and takes the `autostart` verb; `activity` answers its `find`. The hub's rows, ledger, policy and the agents' samples are the sources; every input is injected through `FrameOptions`.
import { BadRequest, NotFound, Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { AutomationRecord, IssueFacts, LaunchRecord, RepoPolicy, Row } from '../../../src/core/model.ts'
import { buildSupply, type FrameSupply } from '../../../src/frame/supply.ts'
import type { AutostartLaunch } from '../../../src/launch/shared-ledger.ts'
import { runningThreadCount } from '../../../src/launch/start-queue.ts'
import { machineProblemsOf, runwayResponse, type RunwayResponse } from '../../../src/usage/runway-response.ts'
import { effectiveLimits } from '../../../src/limits/effective.ts'
import { usagePace } from '../../../src/limits/usage-pace.ts'
import { machineLimitsKey, THREAD_LIMITS_KEY, type ThreadLimits } from '../../../src/limits/store.ts'
import type { FrameTokens } from '../../../src/tokens/outlook.ts'
import { createHeldRead, PAGE_READ_TTL_MS } from './held-read.ts'
import type { FrameSamples } from './frame-samples.ts'

/** The wall frame's pace reads the closes of the last 8 days: 7 prior days plus today in any zone. */
const FRAME_CLOSES_DAYS = 8
const HOUR_MS = 3_600_000

type ScopeBlock = NonNullable<ThreadLimits['machine']>

/** What the hub needs from outside the services' own files. A hub started without it answers every frame read 503. */
export interface FrameOptions {
  now: () => Date
  /** The agents' samples: the token outlook and the activity stream. */
  samples: FrameSamples
  /** The machine whose `machine` limits the usage body carries, and whose autostarts the hour counts (the hub's default machine). */
  host: string
  /** How many threads the machine may run now (`localThreadCap`). */
  cap: () => number
  /** docketship#2500: why starts wait (`EffectiveLimits.loadHold`), or undefined while the machine's load is within its limit. */
  loadHold?: () => string | undefined
  /** The stored thread limits of `machine` (`limitsFromPrefs` over the shared prefs); `host` when none is named. */
  limits: (machine?: string) => ThreadLimits | undefined
  /** Every machine's accepted autostart launches (`HubLedger.autostartLaunches`). */
  autostartLaunches: () => readonly AutostartLaunch[]
  /** #3318: the OpenRouter key's week so far (`WeeklyBudget`), or null when the key or its weekly budget is unknown. Absent: `GET /api/runway` carries `openrouter: null`. */
  openrouterBudget?: () => Promise<{ spendUsd: number; remainingUsd: number; resetsAt: string | null; keyId?: string } | null>
  /** Effective configured launch cap (`modelSelect.threshold` from Settings/config, else 70) for `GET /api/runway` reserve & projection. */
  defaultCap?: () => number | Promise<number>
  /** Sets and removes shared pref keys (a key to its JSON text), names each in the prefs change log, and resolves once `limits()` reads them. Absent: the autostart verb answers 503. */
  writePrefs?: (set: Readonly<Record<string, string>>, remove: readonly string[]) => Promise<void>
}

/** The rows, issues and ledger reads the hub's own services already hold; `createHubApp` fills this from them. */
export interface FrameSources {
  rows(): Promise<readonly Row[]>
  issues(at: Date): Promise<readonly IssueFacts[]>
  policyOf: (repo: string) => Pick<RepoPolicy, 'autostart'> | undefined
  /** The subject keys waiting in the shared start queue. */
  queue: () => Promise<readonly string[]> | readonly string[]
  automation: () => readonly AutomationRecord[]
  launches: () => readonly LaunchRecord[]
  connected: () => string[]
  /** docketship#3321: the machines an autostart pause may name besides `host`: every machine the hub lists (connected, reported or mapped to a T3 environment). */
  machines: () => readonly string[]
}

export interface LimitsUsage {
  running: number
  autostartsLastHour: number | null
  limits: ThreadLimits
  host: string
  /** docketship#4934: the machine's hourly autostart rate in force, below the saved rate while the Claude accounts' weekly use runs ahead of pace. Present only then. */
  autostartsPerHourInForce?: number
  /** docketship#4934: why the rate in force is below the saved rate, or why automation launches nothing. Present only then. */
  usageReason?: string
  /** docketship#4934: true while every Claude account is at the launch cap and automation launches nothing. */
  usageHold?: boolean
}

const unavailable = (): Unavailable => new Unavailable('This hub has no frame sources configured')

/** The prefs an autostart pause changes: the machine block's key, or the shared key holding `total` (and `peerUrl`). A block left empty is removed. */
function autostartPrefsWrite(stored: ThreadLimits | undefined, host: string, scope: 'machine' | 'total', paused: boolean, at: Date): { set: Record<string, string>; remove: string[] } {
  const held: ThreadLimits = stored ?? {}
  const { autostartPausedAt: _old, ...rest } = held[scope] ?? {}
  const block: ScopeBlock = paused ? { ...rest, autostartPausedAt: at.toISOString() } : rest
  if (scope === 'machine') {
    const key = machineLimitsKey(host)
    return Object.keys(block).length === 0 ? { set: {}, remove: [key] } : { set: { [key]: JSON.stringify(block) }, remove: [] }
  }
  const shared = { ...(held.peerUrl === undefined ? {} : { peerUrl: held.peerUrl }), ...(Object.keys(block).length === 0 ? {} : { total: block }) }
  return Object.keys(shared).length === 0 ? { set: {}, remove: [THREAD_LIMITS_KEY] } : { set: { [THREAD_LIMITS_KEY]: JSON.stringify(shared) }, remove: [] }
}

export function createFrameServices(options: FrameOptions | undefined, sources: FrameSources) {
  /** The usage body for `machine` (the hub machine when none is named): its stored limits and its own autostarts of the last hour; `running` counts every machine's threads. */
  const usage = async (machine: string | undefined = options?.host): Promise<LimitsUsage> => {
    if (options === undefined || machine === undefined) throw unavailable()
    const at = options.now().getTime()
    const own = options.autostartLaunches().filter((l) => l.machine.toLowerCase() === machine.toLowerCase() && Date.parse(l.attemptedAt) >= at - HOUR_MS && Date.parse(l.attemptedAt) <= at)
    const limits = options.limits(machine) ?? {}
    // docketship#4934: the rate in force under the usage pace; shown only when it differs from the saved one.
    const effective = effectiveLimits({ stored: limits, usage: usagePace(options.samples.latestUsage(), options.now()) })
    return { running: runningThreadCount(await sources.rows()), autostartsLastHour: own.length, limits, host: machine, ...(effective.savedMachineAutostartsPerHour === undefined || effective.machineAutostartsPerHour === null ? {} : { autostartsPerHourInForce: effective.machineAutostartsPerHour }), ...(effective.usageHold ?? effective.usagePace) === undefined ? {} : { usageReason: effective.usageHold ?? effective.usagePace }, ...(effective.usageHold === undefined ? {} : { usageHold: true }) }
  }
  /** The machine a pause names, spelled as the hub lists it. Throws a 400 for one the hub does not list. */
  const listedMachine = (host: string, name: string): string => {
    const listed = [host, ...sources.machines()]
    const found = listed.find((machine) => machine.toLowerCase() === name.toLowerCase())
    if (found === undefined) throw new BadRequest(`machine ${name} is not one the hub lists; it lists ${[...new Set(listed.map((machine) => machine.toLowerCase()))].join(', ')}`)
    return found
  }
  let writing: Promise<unknown> = Promise.resolve()

  class FrameService {
    /** `GET /api/frame/{supply|tokens|closes}`. */
    async get(id: string, _params: Params): Promise<FrameSupply | FrameTokens | { closes: Array<{ closedAt: string }> }> {
      if (options === undefined) throw unavailable()
      const now = options.now()
      if (id === 'tokens') {
        const outlook = await options.samples.tokens(now)
        if (outlook === null) throw new Unavailable('cswap list has not answered')
        return outlook
      }
      if (id === 'closes') {
        const since = now.getTime() - FRAME_CLOSES_DAYS * 86_400_000
        const closes = (await sources.issues(now))
          .filter((i) => i.kind === 'story' && i.state === 'closed' && i.stateReason?.toUpperCase() === 'COMPLETED' && i.closedAt !== null && Date.parse(i.closedAt) >= since)
          .flatMap((i) => (i.closedAt === null ? [] : [{ closedAt: i.closedAt }]))
        return { closes }
      }
      if (id !== 'supply') throw new NotFound(`No frame record ${id}`)
      return buildSupply({
        rows: await sources.rows(),
        issues: await sources.issues(now),
        policyOf: sources.policyOf,
        queued: ((waiting) => (key: string) => waiting.has(key))(new Set(await sources.queue())),
        automation: sources.automation(),
        launches: sources.launches(),
        cap: options.cap(),
        loadHold: options.loadHold?.(),
        now,
      })
    }
  }

  class LimitsService {
    /** `GET /api/limits/usage[?machine=<name>]`. docketship#3517: `machine` names any machine the hub lists (as `POST /api/limits:autostart` takes it) and the body is that machine's usage; absent is the hub machine. */
    async get(id: string, params: Params): Promise<LimitsUsage> {
      if (id !== 'usage') throw new NotFound(`No limits record ${id}`)
      const named = (params.query as { machine?: unknown } | undefined)?.machine
      if (named === undefined) return usage()
      if (typeof named !== 'string' || named === '') throw new BadRequest('machine must be a non-empty machine name')
      if (options === undefined) throw unavailable()
      return usage(listedMachine(options.host, named))
    }
    /** `POST /api/limits:autostart`: the bridge's `PUT /api/limits/autostart`, writing the shared prefs the bridges read. docketship#3321: `machine` names any machine the hub lists; the answer is that machine's usage body. */
    async autostart(data: unknown, _params: Params): Promise<LimitsUsage> {
      if (options === undefined) throw unavailable()
      const body = typeof data === 'object' && data !== null && 'scope' in data && 'paused' in data ? data : null
      if (body === null || (body.scope !== 'machine' && body.scope !== 'total') || typeof body.paused !== 'boolean') throw new BadRequest('body needs scope (machine or total) and paused (boolean)')
      const { scope, paused } = body
      const named = 'machine' in body ? body.machine : undefined
      if (named !== undefined && (typeof named !== 'string' || named === '')) throw new BadRequest('machine must be a non-empty machine name')
      if (named !== undefined && scope === 'total') throw new BadRequest('machine names one machine, so it needs scope machine')
      const machine = named === undefined ? options.host : listedMachine(options.host, named)
      const writePrefs = options.writePrefs
      if (writePrefs === undefined) throw new Unavailable('This hub has no shared store to write the autostart pause to')
      const run = writing.then(async () => {
        const change = autostartPrefsWrite(options.limits(machine), machine, scope, paused, options.now())
        await writePrefs(change.set, change.remove)
      })
      writing = run.catch(() => undefined)
      try {
        await run
      } catch (error) {
        throw new Unavailable(`could not save the autostart pause to the shared store: ${error instanceof Error ? error.message : String(error)}`)
      }
      return usage(scope === 'machine' ? machine : undefined)
    }
  }

  // docketship#2762: the activity stream is a store read, so the page's read returns the last one and a background read replaces it.
  const activity = options === undefined ? undefined : createHeldRead(() => options.samples.activity(), { ttlMs: PAGE_READ_TTL_MS, now: () => options.now().getTime() })

  class ActivityService {
    /** `GET /api/system/activity`. */
    async find(_params: Params): Promise<{ machines: Awaited<ReturnType<FrameSamples['activity']>>; expected: string[] }> {
      if (activity === undefined) throw unavailable()
      return { machines: await activity.read(), expected: sources.connected() }
    }
  }

  /** #3318: the OpenRouter week is one call to openrouter.ai, so a read answers from the value held for `PAGE_READ_TTL_MS`. A failed read leaves `openrouter: null`. */
  const openrouter = options?.openrouterBudget === undefined ? undefined : createHeldRead(options.openrouterBudget, { ttlMs: PAGE_READ_TTL_MS, now: () => options.now().getTime() })

  class RunwayService {
    /** `GET /api/runway[?series=24h]`. */
    async find(params: Params): Promise<RunwayResponse> {
      if (options === undefined) throw unavailable()
      const series = (params.query as { series?: unknown } | undefined)?.series
      if (series !== undefined && series !== '24h') throw new BadRequest('series takes 24h')
      const budget = await openrouter?.read().catch(() => null)
      const defaultCap = await options.defaultCap?.()
      const now = options.now()
      const machineProblems = machineProblemsOf({ machines: sources.machines(), connected: sources.connected(), reportAt: options.samples.reportAt(), now, startedAt: options.samples.startedAt })
      return runwayResponse({ accounts: await options.samples.usage(), threads: await options.samples.threadUsage(), signInProblems: options.samples.signInProblems(), providers: options.samples.providers(), machineProblems, now, ...(defaultCap === undefined ? {} : { defaultCap }), ...(budget == null ? {} : { openrouter: budget }), series: series === '24h' })
    }
  }

  return { frame: new FrameService(), limits: new LimitsService(), activity: new ActivityService(), runway: new RunwayService() }
}
