import { ANY_ACCOUNT } from './lane.js'

interface Listed {
  instanceId: string
  label: string
  models: Array<{ model: string }>
}

/**
 * The "Any Claude subscription" entry: offered once, with the models every account instance lists, whenever at least one ready instance runs a
 * claude-swap account (`accountIds`). One instance suffices, so a cell keeps working when T3 enables another account's instance in place of the
 * one it names; the launch picks whichever account instance has the most room. Shared by the bridge's routes and the hub's provider list.
 */
export function withAnyAccount<P extends Listed>(providers: P[], accountIds: readonly string[]): P[] {
  const accounts = providers.filter((p) => accountIds.includes(p.instanceId))
  if (accounts.length === 0) return providers
  const models = accounts[0]!.models.filter((m) => accounts.every((a) => a.models.some((x) => x.model === m.model)))
  return models.length === 0 ? providers : [{ instanceId: ANY_ACCOUNT, label: 'Any Claude subscription', models } as P, ...providers]
}

/** The listed instances that run a claude-swap account (max-token subscription capacity), "Any Claude subscription" included; every other instance is API-billed. */
export function subscriptionsOf(providers: Listed[], accountIds: readonly string[]): string[] {
  return providers.filter((p) => p.instanceId === ANY_ACCOUNT || accountIds.includes(p.instanceId)).map((p) => p.instanceId)
}
