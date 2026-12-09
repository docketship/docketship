// #2364: this machine's three samplers, built from the bridge's own functions: `sampleActivity` (thread counts per minute), `readTokenSample` (`cswap list`)
// and T3's host resources. Each returns one sample for the agent to send to the hub, or undefined when the source has nothing to report.
import type { AccountsSample, ActivitySample, AntigravitySample, HostResourcesSample, MemoryPressure, OpenRouterSample, ThreadUsageSample, TokenSample } from '@docketship/contracts'
import { sampleActivity, type ActivityMemory, type ThreadSeen } from '../../../src/activity/sample.js'
import { RunError } from '../../../src/ports/types.js'
import type { ServerConfigUsageSnapshot } from '../../../src/t3/rpc.js'
import { readTokenSample } from '../../../src/tokens/sample.js'
import { errorMessage } from '../../../src/util/errors.js'
import { parseAgyUsageJson } from '../../../src/usage/antigravity-provider.js'
import type { OpenRouterKeyReading } from '../../../src/usage/openrouter-provider.js'
import { accountsSampleOf } from '../../../src/usage/t3-provider.js'
import { createThreadUsageSampler, type TurnUsageRow } from '../../../src/usage/turn-usage.js'

export interface AgentSamplers {
  /** The thread-count entry for this sample time; undefined when T3's open threads cannot be read. */
  activity?: () => Promise<ActivitySample | undefined>
  /** A `cswap list` reading; undefined when `cswap` is absent or its run failed (the failure is warned, never thrown). */
  /** `hubSalt` is the salt of the hub's welcome (docketship#3345); absent for a hub that sends none. */
  tokens?: (hubSalt?: string) => Promise<TokenSample | undefined>
  /** T3's host-resource reading. Rejects when T3 does not answer. */
  resources?: () => Promise<HostResourcesSample>
  /** docketship#3448: T3's Claude instances as accounts keyed by signed-in identity, and its sign-in problems; undefined when T3's config cannot be read (warned, never thrown). */
  accounts?: (hubSalt?: string) => Promise<AccountsSample | undefined>
  /** docketship#3460: this machine's OpenRouter key as a salted hash with the week's spend; undefined when the machine has no key or the key reports no week (warned on a failed read, never thrown). */
  openrouter?: (hubSalt?: string) => Promise<OpenRouterSample | undefined>
  /** Antigravity quota pools from `agy usage --json`; undefined when `agy` is absent or reports no groups (warned on a failed read, never thrown). */
  antigravity?: (hubSalt?: string) => Promise<AntigravitySample | undefined>
  /** docketship#5026: the Claude turns T3 completed since the last sample, with `more` true while a full sample leaves further turns waiting; undefined when none completed or T3's database cannot be read (warned, never thrown). */
  threadUsage?: () => Promise<{ sample: ThreadUsageSample; more: boolean } | undefined>
}

export interface SamplerSources {
  /** The machine's host name, as the bridge's activity entry carries it. */
  host: string
  now: () => Date
  /** Every open thread of T3's database (the bridge's `OpenThreadsReader`); absent: no activity samples. */
  openThreads?: { read(): Promise<{ ok: true; threads: ThreadSeen[] } | { ok: false; reason?: string }> }
  /** Stdout of `cswap list`, or null when `cswap` does not exist on this machine; absent: no token samples. */
  cswapList?: () => Promise<string | null>
  /** T3's `server.getHostResources`; absent: no resource samples. */
  hostResources?: () => Promise<HostResourcesSample>
  /** docketship#2500: this machine's 1-minute load average, added to each resources sample as `loadOne`. Absent: the sample carries none. */
  loadOne?: () => number
  /** docketship#3005: the share of CPU time not idle over the last 60 s, added to each resources sample as `cpuBusy`; undefined while the sampler has no reading. Absent: the sample carries none. */
  cpuBusy?: () => number | undefined
  /** docketship#3020: macOS memory pressure, added to each resources sample as `memoryPressure`; undefined on a host that has none. Absent: the sample carries none. */
  memoryPressure?: () => Promise<MemoryPressure | undefined>
  /** docketship#3313: turns an account email into the account's `key` (`accountKeyOf` with this install's salt), so the email never leaves the agent. Absent: the token sample carries no keys. */
  accountKey?: (email: string, hubSalt?: string) => string
  /** docketship#3448: T3's `server.getConfig` provider snapshot; absent: no account samples. */
  t3Providers?: () => Promise<ServerConfigUsageSnapshot>
  /** docketship#3448: turns a signed-in email and workspace id into the account's key (`identityKeyOf` with this install's salt), so the email never leaves the agent. Absent: no account samples. */
  identityKey?: (email: string, workspaceId: string, hubSalt?: string) => string
  /** Fallback workspace/organization UUID for a Claude instance when T3's `server.getConfig` omits `auth.workspaceId` (`readInstanceWorkspaces`). */
  workspaceIdOf?: (instanceId: string) => string | undefined
  /** docketship#3460: the key this machine's `OPENROUTER_API_KEY` names, read from OpenRouter, or null when there is no key or it reports no weekly budget. Absent: no OpenRouter samples. */
  openRouterKey?: () => Promise<OpenRouterKeyReading | null>
  /** docketship#3460: turns a key's identity into its account key (`openRouterKeyOf` with the hub's salt, else this install's), so the key never leaves the agent. Absent: no OpenRouter samples. */
  openRouterKeyHash?: (keyIdentity: string, hubSalt?: string) => string
  /** Stdout of `agy usage --json`, or null when `agy` does not exist on this machine; absent: no Antigravity samples. */
  agyUsage?: () => Promise<string | null>
  /** Turns an Antigravity quota group id into its account key (`antigravityKeyOf` with the hub's salt, else this install's). Absent: no Antigravity samples. */
  antigravityKey?: (groupId: string, hubSalt?: string) => string
  /** docketship#5026: T3's completed Claude turns after an ISO time, with their token fields (`queryTurnUsageSince`); absent: no thread-usage samples. */
  turnUsage?: (sinceIso: string) => readonly TurnUsageRow[]
  /** Where a failed token sample is reported. */
  warn: (message: string) => void
}

/** The `cswap list` text, or null when the program does not exist (a spawn ENOENT); any other failure rethrows. */
export async function cswapListIfPresent(run: () => Promise<string>): Promise<string | null> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof RunError && error.code === 'ENOENT') return null
    throw error
  }
}

export function createSamplers(sources: SamplerSources): AgentSamplers {
  const { openThreads, cswapList, accountKey, hostResources, loadOne, cpuBusy, memoryPressure, t3Providers, identityKey, workspaceIdOf, openRouterKey, openRouterKeyHash, agyUsage, antigravityKey, turnUsage } = sources
  let memory: ActivityMemory | undefined
  return {
    ...(openThreads === undefined
      ? {}
      : {
          activity: async () => {
            const result = await openThreads.read()
            if (!result.ok) return undefined
            const { entry, next } = sampleActivity(sources.host, sources.now().getTime(), memory, result.threads)
            memory = next
            return entry
          },
        }),
    ...(cswapList === undefined
      ? {}
      : {
          tokens: async (hubSalt?: string) => {
            const now = sources.now()
            let text: string | null
            try {
              text = await cswapList()
            } catch (error) {
              sources.warn(`agent: token sample failed: ${errorMessage(error)}`)
              return undefined
            }
            if (text === null) return undefined
            try {
              const reading = await readTokenSample(async () => text, now, accountKey === undefined ? undefined : (email) => accountKey(email, hubSalt))
              return { at: reading.sample.at, machineId: sources.host, accounts: reading.accounts }
            } catch (error) {
              sources.warn(`agent: token sample failed: ${errorMessage(error)}`)
              return undefined
            }
          },
        }),
    ...(t3Providers === undefined || identityKey === undefined
      ? {}
      : {
          accounts: async (hubSalt?: string) => {
            try {
              const { providers } = await t3Providers()
              const sample = accountsSampleOf({
                providers,
                machineId: sources.host,
                at: sources.now(),
                identityKey: (email, workspaceId) => identityKey(email, workspaceId, hubSalt),
                ...(workspaceIdOf === undefined ? {} : { workspaceIdOf }),
              })
              return sample
            } catch (error) {
              sources.warn(`agent: account sample failed: ${errorMessage(error)}`)
              return undefined
            }
          },
        }),
    ...(openRouterKey === undefined || openRouterKeyHash === undefined
      ? {}
      : {
          openrouter: async (hubSalt?: string) => {
            try {
              const reading = await openRouterKey()
              if (reading === null) return undefined
              const { keyId, spendUsd, remainingUsd, resetsAt } = reading
              return { at: sources.now().toISOString(), machineId: sources.host, keys: [{ accountKey: openRouterKeyHash(keyId, hubSalt), spendUsd, remainingUsd, resetsAt }] }
            } catch (error) {
              sources.warn(`agent: openrouter sample failed: ${errorMessage(error)}`)
              return undefined
            }
          },
        }),
    ...(agyUsage === undefined || antigravityKey === undefined
      ? {}
      : {
          antigravity: async (hubSalt?: string) => {
            let stdout: string | null
            try {
              stdout = await agyUsage()
            } catch (error) {
              sources.warn(`agent: antigravity sample failed: ${errorMessage(error)}`)
              return undefined
            }
            if (stdout === null) return undefined
            try {
              const groups = parseAgyUsageJson(stdout).map((g) => ({
                accountKey: antigravityKey(g.groupId, hubSalt),
                groupId: g.groupId,
                label: g.label,
                windows: g.windows,
              }))
              if (groups.length === 0) return undefined
              return { at: sources.now().toISOString(), machineId: sources.host, groups }
            } catch (error) {
              sources.warn(`agent: antigravity sample failed: ${errorMessage(error)}`)
              return undefined
            }
          },
        }),
    ...(turnUsage === undefined
      ? {}
      : (() => {
          const sampler = createThreadUsageSampler({ read: turnUsage, now: sources.now, machineId: sources.host })
          return {
            threadUsage: async () => {
              try {
                return sampler.next()
              } catch (error) {
                sources.warn(`agent: thread usage sample failed: ${errorMessage(error)}`)
                return undefined
              }
            },
          }
        })()),
    ...(hostResources === undefined
      ? {}
      : {
          resources:
            loadOne === undefined && cpuBusy === undefined && memoryPressure === undefined
              ? hostResources
              : async () => {
                  const busy = cpuBusy?.()
                  const pressure = await memoryPressure?.()
                  return { ...(await hostResources()), ...(loadOne === undefined ? {} : { loadOne: loadOne() }), ...(busy === undefined ? {} : { cpuBusy: busy }), ...(pressure === undefined ? {} : { memoryPressure: pressure }) }
                },
        }),
  }
}
