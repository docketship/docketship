// #2364: what the hub does with the samples its agents send. An activity sample is appended to the shared `activity` stream, where the bridges write the same data, so every reader
// agrees. #3314, #3448: an `accounts` sample (T3's Claude instances keyed by signed-in identity) goes through the `t3` usage provider into the per-account `usage-readings` store (7 days),
// and the frame's pooled series is derived from it; without `writeSamples` the bridges' `frame:token-samples` key is read as before. A token sample (`cswap list`) feeds only the frame's
// account list. The newest reading of each cswap account (keyed by `key`, #3313), each machine's account report and the host-resource readings stay in memory.
import type { AccountsSample as AccountsReport, AntigravitySample as AntigravityReport, HostResourcesSample, ThreadUsageSample as ThreadUsageReport, OpenRouterSample as OpenRouterReport, TokenSample as TokenReport } from '@docketship/contracts'
import { ACTIVITY_LOG, ACTIVITY_MAX_LEN, readActivity } from '../../../src/activity/sample.ts'
import type { ParsedAccount } from '../../../src/tokens/cswap-parse.ts'
import { SAMPLE_WINDOW_MS, tokenOutlook, type FrameTokens } from '../../../src/tokens/outlook.ts'
import { TOKEN_SAMPLES_KEY, tokenSamplesIn } from '../../../src/tokens/sample.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { collectUsage } from '../../../src/usage/collect.ts'
import { pooledSeries } from '../../../src/usage/pooled.ts'
import { createAntigravityUsageProvider } from '../../../src/usage/antigravity-provider.ts'
import { createOpenRouterUsageProvider, type OpenRouterKeyReading, type ReportedOpenRouterKey } from '../../../src/usage/openrouter-provider.ts'
import type { UsageProvider } from '../../../src/usage/provider.ts'
import type { RunwayProvider } from '../../../src/usage/runway-response.ts'
import { createT3UsageProvider, signInProblemsOf } from '../../../src/usage/t3-provider.ts'
import { createUsageStore, USAGE_READINGS_SET, type StoredAccountUsage } from '../../../src/usage/store.ts'
import { launchCapsOf, ownerReserve, type StartedBy, type ThreadUsageRecord } from '../../../src/usage/owner-reserve.ts'
import { createThreadUsageStore, THREAD_USAGE_SET } from '../../../src/usage/thread-usage-store.ts'
import { writableSets } from './ledger-sync.ts'

/** The store names the hub writes for samples: the `activity` log and the `usage-readings` record set. */
const SAMPLE_LOGS = [ACTIVITY_LOG] as const
const SAMPLE_SETS = [USAGE_READINGS_SET, THREAD_USAGE_SET] as const

/** One account's newest reading, with the machine that sent it and the time the machine took it. */
interface AccountReading {
  account: ParsedAccount
  machineId: string
  at: number
}

/** The key one account is stored under: its `key` when the agent sent one, else the machine and its local index (an agent that predates #3313). */
const readingKey = (machineId: string, account: ParsedAccount): string => account.key ?? `${machineId}:${account.index}`

/**
 * `reported` from `machineId` at `at` folded into `readings`: a key's reading is replaced when this one is at least as new, and a key this machine held before but no
 * longer reports is dropped (the machine no longer lists that account). Another machine's reading of a key stays unless this one is newer.
 */
function foldReport(readings: Map<string, AccountReading>, machineId: string, at: number, reported: readonly ParsedAccount[]): void {
  const seen = new Set<string>()
  for (const account of reported) {
    const key = readingKey(machineId, account)
    seen.add(key)
    const held = readings.get(key)
    if (held === undefined || at >= held.at) readings.set(key, { account, machineId, at })
  }
  for (const [key, held] of [...readings]) if (held.machineId === machineId && !seen.has(key)) readings.delete(key)
}

/**
 * One account per key, ordered by local index, machine and key. Two accounts that share an index (each machine counts its own from 1) are numbered 1 to n in that order,
 * so the wall frame's `Account N` labels stay distinct.
 */
function mergedEntries(readings: ReadonlyMap<string, AccountReading>): Array<{ key: string; account: ParsedAccount }> {
  const ordered = [...readings.entries()]
    .sort(([ka, a], [kb, b]) => a.account.index - b.account.index || a.machineId.localeCompare(b.machineId) || ka.localeCompare(kb))
    .map(([key, held]) => ({ key, account: held.account }))
  const indexes = ordered.map((e) => e.account.index)
  return new Set(indexes).size === indexes.length ? ordered : ordered.map((e, i) => ({ key: e.key, account: { ...e.account, index: i + 1 } }))
}

const mergedAccounts = (readings: ReadonlyMap<string, AccountReading>): ParsedAccount[] => mergedEntries(readings).map((e) => e.account)

/** The fields of a `samples` message. */
interface SamplesInput {
  activity?: { host: string; t: number; running: number; opened: number; closed: number; paused: number } | undefined
  tokens?: TokenReport | undefined
  resources?: HostResourcesSample | undefined
  accounts?: AccountsReport | undefined
  openrouter?: OpenRouterReport | undefined
  antigravity?: AntigravityReport | undefined
  threadUsage?: ThreadUsageReport | undefined
}

export interface FrameSamples {
  /** Stores one machine's samples. Rejects when the store write fails. */
  accept(machineId: string, samples: SamplesInput): Promise<void>
  /** The token outlook over each account's newest reading; null before any report (this hub run). */
  tokens(now: Date): Promise<FrameTokens | null>
  /** One pass over the usage providers (#3314). At boot it logs one line when no provider holds a reading. Rejects when the store write fails. */
  collect(): Promise<void>
  /** #3318: every account the usage store holds (#3314), ordered by key; empty while the hub writes no readings. */
  usage(): Promise<StoredAccountUsage[]>
  /** docketship#4934: the accounts `usage()` read last, held for the launch runner's synchronous limits read; empty until the first collect pass (the hub runs one at boot), and re-read after each pass. */
  latestUsage(): readonly StoredAccountUsage[]
  /** Re-reads stored usage and recomputes each account's decaying `launchCap` (e.g. immediately after Settings saves a new `modelSelect.threshold`). */
  refreshUsage(): Promise<void>
  /** #3448: the instances every machine reports as not signed in, by machine and instance id. */
  signInProblems(): Array<{ machineId: string; instanceId: string; message: string | null }>
  /** The owner, 2026-11-25: every enabled T3 provider besides the Claude logins that each machine reports, ordered by machine and instance id. */
  providers(): RunwayProvider[]
  /** The owner, 2026-11-25: when each machine's newest T3 report was taken, by machine id. */
  reportAt(): ReadonlyMap<string, string>
  /** When this hub started taking samples. */
  startedAt: Date
  /** #3448: deletes the stored Claude accounts keyed by instance id or cswap key, so the next T3 pass rebuilds the set. Answers how many went and how many remain. Rejects when the store fails. */
  dropLegacy(): Promise<{ dropped: number; remaining: number }>
  /** docketship#5026: every thread's stored usage with who started it, ordered by thread id; empty while the hub writes no samples. */
  threadUsage(): Promise<ThreadUsageRecord[]>
  /** Each machine's activity from the shared stream, grouped by host. */
  activity(): ReturnType<typeof readActivity>
  /** The newest host-resource reading of each machine and when the hub received it. */
  resources(): ReadonlyMap<string, { reading: HostResourcesSample; receivedAt: number }>
}

export interface FrameSamplesDeps {
  /** The shared store, unprefixed and writable; `createFrameSamples` scopes the writes. */
  store: StateStore
  now: () => Date
  /**
   * Whether the hub appends activity samples to the shared `activity` log and records token samples in the `usage-readings` store. Off: the bridges, which write the `activity` log and
   * `frame:token-samples` until #2368 deletes them, are the only writers (no machine is counted twice); the hub then keeps the cswap accounts and host resources in memory and serves
   * activity and token samples from what the bridges wrote.
   */
  writeSamples: boolean
  /** #3314: the hub's `usage.aliases` config: an account key to the name its stored readings carry. Aliases stay on the hub; the frame's labels stay `Account N`. */
  usageAliases?: Readonly<Record<string, string>>
  /**
   * #3460: the `openrouter` provider's sources: the key the hub reads itself (`keys`, empty when it holds none) and the hub's usage salt. The provider also folds in the keys the agents report,
   * so a key only an agent's machine holds is an account too, and a key the hub and an agent both read is one.
   */
  openrouter?: { keys: () => Promise<readonly OpenRouterKeyReading[]>; salt: () => Promise<string> }
  /** #3314, #3448: usage providers beside the agents' T3 account reports (the `openrouter` provider). */
  usageProviders?: readonly UsageProvider[]
  /** docketship#5026: who started a thread: `automation` when its launch record carries `autostart`, else `owner`. Read when a turn of the thread is stored. Absent: every thread reads `owner`. */
  startedByOf?: (threadId: string) => StartedBy
  /** Effective configured launch cap (`modelSelect.threshold` from Settings/config, else 70) fed into `ownerReserve` and active-hours decay. */
  defaultCap?: () => number | Promise<number>
  log?: (line: string) => void
}

export function createFrameSamples(deps: FrameSamplesDeps): FrameSamples {
  const store = writableSets(deps.store, SAMPLE_SETS, SAMPLE_LOGS)
  const usage = createUsageStore(store)
  const threadUsage = createThreadUsageStore(store)
  /** docketship#4934: the stored accounts as the last read left them (`latestUsage`). */
  let usageCache: StoredAccountUsage[] = []
  // No read at creation: the hub loads the machines' saved reports first (serve.test "before the first ledger read"); the boot collect pass fills the cache.
  const refreshUsage = async (): Promise<void> => {
    const stored = await usage.read()
    const defaultCap = await deps.defaultCap?.()
    // docketship#5026 + active-hours decay: each Claude account carries its effective launch cap (saved threshold or measured reserve, decayed by remaining active coding hours).
    const reserve = ownerReserve({ accounts: stored, threads: await threadUsage.read(), now: deps.now(), ...(defaultCap === undefined ? {} : { defaultCap }) })
    const caps = launchCapsOf(reserve, defaultCap)
    usageCache = stored.map((a) => (a.kind === 'claude-subscription' ? { ...a, launchCap: caps(a.key) } : a))
  }
  /** The newest reading of each account, by account key. */
  let readings = new Map<string, AccountReading>()
  const resources = new Map<string, { reading: HostResourcesSample; receivedAt: number }>()
  /** Each machine's newest `accounts` report (#3448), replaced whole on each report. */
  let accountReports = new Map<string, AccountsReport>()
  const startedAt = deps.now()
  /** The agents' T3 account reports as a usage provider: each account once, from the instance with the newest reading, merged across machines. */
  /** Each machine's newest `openrouter` report (#3460), replaced whole on each report. */
  let openRouterReports = new Map<string, OpenRouterReport>()
  /** Each machine's newest `antigravity` report (`agy usage --json`), replaced whole on each report. */
  let antigravityReports = new Map<string, AntigravityReport>()
  const reportedKeys = (): ReportedOpenRouterKey[] =>
    [...openRouterReports.values()].flatMap((report) => report.keys.map((k) => ({ accountKey: k.accountKey, spendUsd: k.spendUsd, remainingUsd: k.remainingUsd, resetsAt: k.resetsAt, at: Date.parse(report.at) })))
  const openrouter: UsageProvider[] =
    deps.openrouter === undefined
      ? []
      : [createOpenRouterUsageProvider({ ...deps.openrouter, reported: reportedKeys, now: () => deps.now().getTime(), ...(deps.usageAliases === undefined ? {} : { aliases: deps.usageAliases }), ...(deps.log === undefined ? {} : { log: deps.log }) })]
  const t3: UsageProvider = createT3UsageProvider({ reports: () => accountReports, ...(deps.usageAliases === undefined ? {} : { aliases: deps.usageAliases }) })
  const antigravity: UsageProvider = createAntigravityUsageProvider({ reports: () => antigravityReports, ...(deps.usageAliases === undefined ? {} : { aliases: deps.usageAliases }) })
  const collectOnce = collectUsage({ providers: [t3, ...openrouter, antigravity, ...(deps.usageProviders ?? [])], store: usage, now: deps.now, log: deps.log ?? (() => undefined) })
  /** docketship#4934: every collect pass re-reads the store into `latestUsage`. */
  const collect: typeof collectOnce = async (...args) => { await collectOnce(...args); await refreshUsage() }
  /** Account reports are held, recorded and read back; one at a time, so two reports do not drop each other. */
  let tokenWrites: Promise<void> = Promise.resolve()
  return {
    async accept(machineId, samples) {
      if (samples.activity !== undefined && deps.writeSamples) await store.append(ACTIVITY_LOG, samples.activity, ACTIVITY_MAX_LEN)
      if (samples.resources !== undefined) resources.set(machineId, { reading: samples.resources, receivedAt: deps.now().getTime() })
      if (samples.tokens !== undefined) foldReport(readings, machineId, new Date(samples.tokens.at).getTime(), samples.tokens.accounts)
      if (samples.threadUsage !== undefined && deps.writeSamples) {
        const report = samples.threadUsage
        const write = tokenWrites.then(async () => {
          await threadUsage.record(machineId, report.turns, deps.startedByOf ?? (() => 'owner'), deps.now())
          await refreshUsage()
        })
        tokenWrites = write.catch(() => undefined)
        await write
      }
      if (samples.accounts !== undefined) {
        const report = samples.accounts
        if (!deps.writeSamples) {
          accountReports = new Map(accountReports).set(machineId, report)
          return
        }
        const write = tokenWrites.then(async () => {
          // Held in a copy, and kept only once the store write succeeds, so a failed write leaves the held reports as they were.
          const held = accountReports
          accountReports = new Map(accountReports).set(machineId, report)
          try {
            await collect(new Date(report.at))
          } catch (error) {
            accountReports = held
            throw error
          }
        })
        tokenWrites = write.catch(() => undefined)
        await write
      }
      if (samples.openrouter !== undefined) {
        const report = samples.openrouter
        if (!deps.writeSamples) {
          openRouterReports = new Map(openRouterReports).set(machineId, report)
          return
        }
        // The same copy-then-keep as an account report, so a failed store write leaves the held reports as they were.
        const write = tokenWrites.then(async () => {
          const held = openRouterReports
          openRouterReports = new Map(openRouterReports).set(machineId, report)
          try {
            await collect(new Date(report.at))
          } catch (error) {
            openRouterReports = held
            throw error
          }
        })
        tokenWrites = write.catch(() => undefined)
        await write
      }
      if (samples.antigravity !== undefined) {
        const report = samples.antigravity
        if (!deps.writeSamples) {
          antigravityReports = new Map(antigravityReports).set(machineId, report)
          return
        }
        const write = tokenWrites.then(async () => {
          const held = antigravityReports
          antigravityReports = new Map(antigravityReports).set(machineId, report)
          try {
            await collect(new Date(report.at))
          } catch (error) {
            antigravityReports = held
            throw error
          }
        })
        tokenWrites = write.catch(() => undefined)
        await write
      }
    },
    async tokens(now) {
      await tokenWrites
      if (readings.size === 0) return null
      const samples = deps.writeSamples ? pooledSeries(await usage.read(), now, SAMPLE_WINDOW_MS) : tokenSamplesIn(await store.get(TOKEN_SAMPLES_KEY), now)
      return tokenOutlook(samples, mergedAccounts(readings), now)
    },
    // One at a time with the token writes (#3444): a timer pass and a report's pass read and write the same record set, so two at once would drop a point.
    collect: () => {
      const pass = tokenWrites.then(() => collect())
      tokenWrites = pass.catch(() => undefined)
      return pass
    },
    usage: () => usage.read(),
    latestUsage: () => usageCache,
    refreshUsage: () => {
      const pass = tokenWrites.then(() => refreshUsage())
      tokenWrites = pass.catch(() => undefined)
      return pass
    },
    signInProblems: () => signInProblemsOf(accountReports),
    providers: () =>
      [...accountReports.entries()]
        .flatMap(([machineId, report]) => (report.providers ?? []).map((p) => ({ machineId, instanceId: p.instanceId, driver: p.driver, name: p.name, status: p.status, message: p.message })))
        .sort((a, b) => a.machineId.localeCompare(b.machineId) || a.instanceId.localeCompare(b.instanceId)),
    reportAt: () => new Map([...accountReports.entries()].map(([machineId, report]) => [machineId, report.at])),
    startedAt,
    dropLegacy: () => usage.dropLegacy(),
    threadUsage: () => threadUsage.read(),
    activity: () => readActivity(store),
    resources: () => resources,
  }
}
