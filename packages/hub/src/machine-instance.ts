// docketship#3802: a provider instance id belongs to one machine's T3 (the JV2 account is `claudeAgent_2` on one machine and `claudeAgent_jv2` on another). The hub picks the instance from its own
// T3, then the machine; this finds the target machine's id for the same account. Pure.

export interface AccountSourceRow {
  sources?: ReadonlyArray<{ machineId: string; instanceId: string }> | undefined
}

export type InstanceOnMachine = { kind: 'same' | 'mapped'; instanceId: string } | { kind: 'miss' }

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/**
 * The instance to send to `machine` for the picked `instanceId`. The hub picks from its own T3, so the account is the one whose sources list `instanceId` on `from` (the hub's machine); the answer is
 * that account's instance on `machine`. Without such an account: itself when `machine` lists it, the counterpart an account holding it names on `machine`, else the environment `instanceMap`
 * entry; a miss when none applies. The owner, 2026-12-03: one id names different accounts on different machines (`claudeAgent` was Ultra on the hub and Team 1 on the other machine), and a
 * match on `machine` alone sent every Ultra pick there to Team 1.
 */
export function instanceOnMachine(input: { instanceId: string; machine: string; from?: string | undefined; accounts: readonly AccountSourceRow[]; instanceMap?: Record<string, string> | undefined }): InstanceOnMachine {
  const { instanceId, machine, from, accounts, instanceMap } = input
  const picked = from === undefined ? undefined : accounts.find((account) => (account.sources ?? []).some((s) => same(s.machineId, from) && s.instanceId === instanceId))
  if (picked !== undefined) {
    const own = (picked.sources ?? []).find((s) => same(s.machineId, machine))
    if (own !== undefined) return own.instanceId === instanceId ? { kind: 'same', instanceId } : { kind: 'mapped', instanceId: own.instanceId }
  }
  for (const account of accounts) {
    const sources = account.sources ?? []
    if (sources.some((s) => same(s.machineId, machine) && s.instanceId === instanceId)) return { kind: 'same', instanceId }
    if (!sources.some((s) => s.instanceId === instanceId)) continue
    const own = sources.find((s) => same(s.machineId, machine))
    if (own !== undefined) return { kind: 'mapped', instanceId: own.instanceId }
  }
  const mapped = instanceMap?.[instanceId]
  return mapped === undefined ? { kind: 'miss' } : { kind: 'mapped', instanceId: mapped }
}

/**
 * The `instanceMap` of the environment for `machine` (docketship#3822). Hub machine ids are hostnames (`Alpha.local`) and config environment ids are short (`alpha`), so an exact id match
 * (case-insensitive) wins and the hostname's first label is the fallback.
 */
export function environmentInstanceMap(environments: ReadonlyArray<{ id: string; instanceMap?: Record<string, string> | undefined }>, machine: string): Record<string, string> | undefined {
  const id = machine.toLowerCase()
  const firstLabel = id.split('.')[0]
  const found = environments.find((e) => e.id.toLowerCase() === id) ?? environments.find((e) => e.id.toLowerCase() === firstLabel)
  return found?.instanceMap
}
