// #2364: the real local sources of the agent's activity and token samplers: T3's open threads on a worker thread (the bridge's `createOpenThreadsReader`) and the
// `claude-swap` program through the env port. cli-main.ts loads this file with a dynamic import, so the other agent paths never load the worker adapter.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createOpenThreadsReader } from './source/t3-open-threads.js'
import { runAgyUsage } from '../../../src/adapters/agy-usage.js'
import { loadUsageSalt, usageSaltFor } from '../../../src/adapters/usage-salt.js'
import { DEFAULT_CONFIG_DIR, type Config } from '../../../src/config/config.js'
import { openRouterDeps } from '../../../src/model-select/openrouter-key.js'
import { weekBaselineFile } from '../../../src/model-select/week-baseline-store.js'
import { defaultT3DbPath, queryTurnUsageSince, withT3Db } from '../../../src/t3/db.js'
import { readInstanceWorkspaces } from '../../../src/t3/provider-cache.js'
import { ports } from '../../../src/ports/index.js'
import { accountKeyOf, antigravityKeyOf, identityKeyOf, openRouterKeyOf } from '../../../src/tokens/account-key.js'
import { realCswapList } from '../../../src/tokens/sampler.js'
import { readMemoryPressure } from './memory-pressure.js'
import { cswapListIfPresent, type SamplerSources } from './samplers.js'
import type { OpenRouterKeyReading } from '../../../src/usage/openrouter-provider.js'
import type { TurnUsageRow } from '../../../src/usage/turn-usage.js'

/** docketship#3020: `sysctl` through the env port; a host without it (or without the key) makes the sample carry no `memoryPressure`. */
const realSysctl = async (args: readonly string[]): Promise<string> => (await ports().env.run('sysctl', args, { timeoutMs: 5_000 })).stdout

/** docketship#3313: `~/.config/docketship/usage-salt`, read on each account key; with no file the hub's salt applies (#3345), and only a hub that sends none makes the first key create it, so a machine with no `cswap` never writes it. */
export const USAGE_SALT_PATH = join(DEFAULT_CONFIG_DIR, 'usage-salt')

/**
 * docketship#3460: the key this machine's model-select lane reads (`OPENROUTER_API_KEY`, else OpenCode's OpenRouter key) and its week, through the same reader the hub uses. A key with no weekly
 * budget of its own reads this machine's `openrouter.weeklyAllowanceUsd` against a baseline file beside the config. Null when the machine has no key, or the key has no week or no label.
 */
export function realOpenRouterKey(readConfig: () => Config, env: NodeJS.ProcessEnv = process.env): () => Promise<OpenRouterKeyReading | null> {
  return async () => {
    const config = readConfig()
    const key = await openRouterDeps({
      env,
      envFile: join(DEFAULT_CONFIG_DIR, 'env'),
      home: homedir(),
      fetch: (...args) => fetch(...args),
      ...(config.openrouter?.weeklyAllowanceUsd === undefined
        ? {}
        : { weekly: { config: { allowanceUsd: config.openrouter.weeklyAllowanceUsd, weekStarts: config.openrouter.weekStarts ?? 'monday' }, store: weekBaselineFile(join(DEFAULT_CONFIG_DIR, 'openrouter-week.json')) } }),
    }).openRouterKey?.()
    if (key?.weekly === undefined || key.keyId === undefined) return null
    return { keyId: key.keyId, spendUsd: key.weekly.spendUsd, remainingUsd: key.weekly.remainingUsd, resetsAt: key.weekly.resetsAt }
  }
}

export function realSampling(readConfig: () => Config, saltPath: string = USAGE_SALT_PATH): Pick<SamplerSources, 'openThreads' | 'cswapList' | 'accountKey' | 'identityKey' | 'workspaceIdOf' | 'memoryPressure' | 'turnUsage' | 'openRouterKey' | 'openRouterKeyHash' | 'agyUsage' | 'antigravityKey'> {
  return {
    openRouterKey: realOpenRouterKey(readConfig),
    // docketship#5026: T3's completed Claude turns after a time, read from its database on this machine.
    turnUsage: (sinceIso) => withT3Db(defaultT3DbPath(), (db) => queryTurnUsageSince(db, sinceIso) as unknown as TurnUsageRow[]),
    // docketship#3460: the hub's salt wins over a local `usage-salt` file, as for `identityKey`, so a key two machines read has one hash.
    openRouterKeyHash: (keyIdentity, hubSalt) => openRouterKeyOf(keyIdentity, hubSalt ?? loadUsageSalt(saltPath)),
    agyUsage: () => cswapListIfPresent(runAgyUsage),
    antigravityKey: (groupId, hubSalt) => antigravityKeyOf(groupId, hubSalt ?? loadUsageSalt(saltPath)),
    openThreads: createOpenThreadsReader({ dbPath: defaultT3DbPath() }),
    cswapList: () => cswapListIfPresent(realCswapList),
    accountKey: (email, hubSalt) => accountKeyOf(email, usageSaltFor(saltPath, hubSalt)),
    // docketship#3448: the hub's salt wins over a local `usage-salt` file, so one account read on two machines has one key; a machine with a hub that sends none keys with its own file.
    identityKey: (email, workspaceId, hubSalt) => identityKeyOf(email, workspaceId, hubSalt ?? loadUsageSalt(saltPath)),
    workspaceIdOf: (instanceId) => readInstanceWorkspaces()[instanceId],
    memoryPressure: () => readMemoryPressure(realSysctl),
  }
}
