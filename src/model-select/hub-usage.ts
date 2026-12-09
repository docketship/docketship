import type { StoredAccountUsage } from '../usage/store.js'
import type { Account } from './types.js'

/** docketship#4943: a hub reading newer than this counts as current. */
const HUB_READING_MAX_AGE_MS = 3_600_000

/** The hub's current Claude-subscription readings as `Account`s, with the instance map `laneFromInstances` takes. Each account's name is its instance id. */
export interface HubAccounts {
  accounts: Account[]
  instances: Record<string, string>
}

/**
 * docketship#4943: converts the hub's stored readings (`src/usage/store.ts`) into the `Account` shape `claude-swap list` parses to. An account counts when it is a
 * `claude-subscription`, its newest point was confirmed within `HUB_READING_MAX_AGE_MS` of `nowMs`, and it has a T3 instance in `sources` (the one on `machineId` when one matches, else
 * the first). Returns `undefined` when no account counts, so the caller falls back to `claude-swap list`.
 */
export function hubAccountsOf(usage: readonly StoredAccountUsage[], nowMs: number, machineId?: string): HubAccounts | undefined {
  const accounts: Account[] = []
  const instances: Record<string, string> = {}
  for (const stored of usage) {
    if (stored.kind !== 'claude-subscription') continue
    const point = stored.points[stored.points.length - 1]
    if (point === undefined || nowMs - point.lastAt > HUB_READING_MAX_AGE_MS) continue
    const source = stored.sources?.find((s) => machineId !== undefined && s.machineId.toLowerCase() === machineId.toLowerCase()) ?? stored.sources?.[0]
    if (source === undefined || /\s/.test(source.instanceId)) continue
    const five = point.windows.find((w) => w.name === '5h')?.usedPct
    const seven = point.windows.find((w) => w.name === '7d')?.usedPct
    accounts.push({
      name: source.instanceId,
      sevenDayPercent: seven ?? null,
      ...(five === undefined ? {} : { sessionPercent: five }),
      ...(stored.launchCap === undefined ? {} : { launchCap: stored.launchCap }),
    })
    instances[source.instanceId.toLowerCase()] = source.instanceId
  }
  return accounts.length === 0 ? undefined : { accounts, instances }
}
