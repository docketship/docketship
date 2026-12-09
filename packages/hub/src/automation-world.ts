// docketship#2368: the sources the hub's automation runners read and the world one pass reads from them. The runners (`automation-settle.ts`, `automation-message.ts`, `automation-launch.ts`, `automation-github.ts`) share one read of the sources here.
import { z } from 'zod'
import type { StateStore } from '../../../src/state/state-store.ts'
import type { GithubSnapshot, LedgerSnapshot, PolicySnapshot, Row, ThreadFacts } from '../../../src/core/model.ts'
import { profileFor, type ProviderProfile } from '../../../src/core/provider-profile.ts'
import { createStoryBudget, type StoryBudget, type StoryBudgetLimits } from '../../../src/budget/story-budget.ts'
import type { LaunchProbes } from './automation-launch-rules.ts'
import type { RowFeed } from './row-feed.ts'

/** What the runners read of the story budget: the bridge's `spend` and `check`, over a store view that cannot write. */
export type ReadOnlyStoryBudget = Pick<StoryBudget, 'check' | 'spend' | 'limits' | 'recordRun' | 'recordRuns'>

/**
 * The bridge's `createStoryBudget` over a view of the shared store that never writes: `append` rejects, `setIfAbsent` answers false (no park claim, so `check` parks nothing)
 * and `park` rejects. `spend` and `check` are the bridge's code, so the counts and hits are the bridge's. `recordRun` and `recordRuns` count nothing: the bridge counts a run of a hookless
 * thread as a turn, and a story's running hours, on its own pass.
 */
export function readOnlyStoryBudget(options: { store: Pick<StateStore, 'readAfter'>; now: () => Date; limits?: StoryBudgetLimits | (() => StoryBudgetLimits) }): ReadOnlyStoryBudget {
  const refuse = (): never => {
    throw new Error('the read-only story budget does not write')
  }
  // One read per log page for the life of this object: serve.ts builds one per refresh, so the guard targets and budget-stop share a read of each story's log.
  const pages = new Map<string, ReturnType<StateStore['readAfter']>>()
  const readAfter: StateStore['readAfter'] = (...args) => {
    const key = JSON.stringify(args)
    const held = pages.get(key) ?? options.store.readAfter(...args)
    pages.set(key, held)
    return held
  }
  const real = createStoryBudget({
    store: { readAfter, append: async () => refuse(), setIfAbsent: async () => false },
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    now: options.now,
    park: async () => refuse(),
    holder: 'hub-read-only',
    warn: () => undefined,
  })
  return { get limits() { return real.limits }, spend: real.spend, check: real.check, recordRun: async () => false, recordRuns: async () => undefined }
}


const SentModelRecord = z.object({ instanceId: z.string().min(1), model: z.string().min(1) })

/**
 * The provider profile of each unsettled thread's sent model, as the live budget runner reads it: the hub's own record (`sentModels`, the one object the runner gets), else the shared
 * `sent-model` set. The shared set is read once, with the ids the hub record lacks. A settled thread and a thread with no record get no entry.
 */
export async function sentModelProfiles(from: { sentModels: { get(threadId: string): { instanceId: string; model: string } | undefined | Promise<{ instanceId: string; model: string } | undefined> } | undefined; shared: Pick<StateStore, 'getRecords'> }, threads: readonly ThreadFacts[]): Promise<Map<string, ProviderProfile>> {
  const profiles = new Map<string, ProviderProfile>()
  const unknown: string[] = []
  for (const t of threads) {
    if (t.settledAt !== null) continue
    const sent = await from.sentModels?.get(t.threadId)
    if (sent === undefined) unknown.push(t.threadId)
    else profiles.set(t.threadId, profileFor(sent))
  }
  if (unknown.length > 0) {
    const records = await from.shared.getRecords('sent-model', unknown)
    for (const id of unknown) {
      const parsed = SentModelRecord.safeParse(records[id])
      if (parsed.success) profiles.set(id, profileFor(parsed.data))
    }
  }
  return profiles
}

export interface AutomationSources {
  /** docketship#2648: the changed-subject feed. A runner converted to it evaluates the subjects the feed names (`hubWorld` plus `scopedDueInput`) and derives no row. */
  rowFeed?: RowFeed
  /** #2584 P4: the rows from the hub store's incremental derive, current as of the call. With it a derive reads them instead of calling `deriveRows`. Default: the full derive. */
  incrementalRows?: () => Promise<readonly Row[]>
  github(): Promise<GithubSnapshot> | GithubSnapshot
  threads(): Promise<readonly ThreadFacts[]> | readonly ThreadFacts[]
  ledger(): LedgerSnapshot
  policy(): PolicySnapshot
  /** The bridges' shared start queue (subject keys). Default: none. */
  startQueue?: () => readonly string[]
  /** The shared `autostart:repos` allowlist (lowercase), or null when unset. Default: null. */
  autostartRepos?: () => readonly string[] | null
  /** Moves when any source above would answer differently; the loop skips a refresh while it holds still. Default: refresh every pass. */
  version?: () => string
  /** docketship#2457: how many more autostarts the hour's rates allow at `at`, or null when no rate is set (`autostartBudgetNow` in automation-launch.ts over the shared `autostart-launch` entries). Absent: no budget, as before. */
  autostartBudget?: (at: Date) => number | null
  /** The inputs below are missing on the hub today; a source that supplies one removes its `input-missing` decisions. */
  threadLimits?: () => { maxThreads: number } | null
  pendingRequests?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>
  /** Per thread: whether a scheduled task is bound to it, or null when the agent could not read its task list. A thread the map leaves out reads as null, so the guard fails closed on it as the bridge's does. */
  scheduledTasks?: () => Promise<ReadonlyMap<string, boolean | null>> | ReadonlyMap<string, boolean | null>
  /** The story budget the bridge reads (`readOnlyStoryBudget` over the shared store). Without it a budget-stop candidate records `input-missing:story-budget`. */
  storyBudget?: () => ReadOnlyStoryBudget
  /** Whether the hub has a gh login to park a story with. The live runner leaves a budget settle-guard to the bridges without one (automation-budget.ts), so without this source that decision records `input-missing:gh-login`. */
  ghAvailable?: () => boolean
  peerUsage?: () => unknown
  followUpModelTable?: () => unknown
  /** The provider profile of each thread docketship sent a model to, as the bridge's `ledger.sentModel` and `profileFor` give it. A thread with no entry is not guarded. Without it the provider guard is not evaluated (no `settle-guard` or `guard-ask` decision). */
  providers?: (threads: readonly ThreadFacts[]) => Promise<ReadonlyMap<string, ProviderProfile>> | ReadonlyMap<string, ProviderProfile>
  /** The repos (lowercase) Settings turned off; the launch picks leave their rows out. Default: none. */
  disabledRepos?: () => readonly string[]
  /** The lane a thread was launched on; without it the quota relaunch pick is not evaluated. */
  laneOf?: (threadId: string) => 'claude' | 'openrouter' | null
  /** docketship#3803: the Claude account instance a thread ran on, and the Claude instances the hub knows. */
  instanceOf?: (threadId: string) => string | null
  claudeInstances?: () => readonly string[]
  /** `modelSelect.overflow`. Default false. */
  overflow?: () => boolean | Promise<boolean>
  /** The probes of the cause-cleared pick; without them that pick is not evaluated. */
  launchProbes?: () => LaunchProbes
  /** The commit statuses of a PR head (contexts), as the launch runner's `checks.statuses` reads them; without it the done-check pick records `input-missing:done-check-statuses`. */
  doneCheckStatuses?: (repo: string, sha: string) => Promise<readonly string[]>
}


/** How long a read serves every runner. */
const DERIVE_REUSE_MS = 5_000

export type HubRead = 'shared' | 'exact'

/** The sources a pass reads, with no row: the threads the agents report, the GitHub snapshot, the merged ledger and the policy (docketship#2648). */
export interface HubWorld {
  at: Date
  threads: ThreadFacts[]
  github: GithubSnapshot
  ledger: LedgerSnapshot
  policy: PolicySnapshot
  t3: { threads: ThreadFacts[]; problem: null }
}
const lastWorld = new WeakMap<object, { version: string; at: number; world: Promise<HubWorld> }>()

async function readWorld(sources: Pick<AutomationSources, 'github' | 'threads' | 'ledger' | 'policy'>, at: Date): Promise<HubWorld> {
  const threads = [...(await sources.threads())]
  return { at, threads, github: await sources.github(), ledger: sources.ledger(), policy: sources.policy(), t3: { threads, problem: null } }
}

/**
 * docketship#2648: the world without rows. The same reuse rule applies (a `shared` read takes a world under `DERIVE_REUSE_MS` old; an `exact` read only at the same version), so the runners of one hub share one read of the sources. A runner that
 * evaluates the subjects a `RowFeed` names reads the world here and the rows from the feed; it never derives a row.
 */
export async function hubWorld(sources: Pick<AutomationSources, 'github' | 'threads' | 'ledger' | 'policy' | 'version'>, at: Date, read: HubRead = 'shared'): Promise<HubWorld> {
  const version = sources.version?.()
  if (version === undefined) return readWorld(sources, at)
  const held = lastWorld.get(sources.ledger)
  if (held !== undefined && (read === 'shared' || held.version === version) && at.getTime() >= held.at && at.getTime() - held.at < DERIVE_REUSE_MS) return { ...(await held.world), at }
  const entry = { version, at: at.getTime(), world: readWorld(sources, at) }
  lastWorld.set(sources.ledger, entry)
  entry.world.catch(() => { if (lastWorld.get(sources.ledger) === entry) lastWorld.delete(sources.ledger) })
  return entry.world
}
