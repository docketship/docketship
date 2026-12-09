// docketship#3802: the hub picks a provider instance from its own T3, then a machine. An account's instance id differs per machine (claudeAgent_2 on one, claudeAgent_jv2 on the other), so the launch
// sends the target machine's own id for the same account. The rig: beta is the default machine, venus the other agent; the fake agents record the instance they receive.
import { afterEach, describe, expect, it } from 'vitest'
import { environmentInstanceMap } from '../../../packages/hub/src/machine-instance.js'
import { REPO, rig, stopRigs, verb, type Rig } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

const MODELS = [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }]
const PROVIDERS = [
  { instanceId: 'claudeAgent', label: 'Claude', models: MODELS },
  { instanceId: 'claudeAgent_2', label: 'Claude (account 2)', models: MODELS },
]
const press = { environmentId: 'env-venus', modelSelection: { instanceId: 'claudeAgent_2', model: 'claude-sonnet-5-5' } }
const account = (sources: Array<{ machineId: string; instanceId: string }>) => async () => [{ key: 'acct-2', label: 'Account 2', kind: 'claude', points: [], sources }]

async function launching(over: Record<string, unknown>): Promise<Rig & { lines: string[] }> {
  const lines: string[] = []
  const r = await rig({ providers: PROVIDERS, registry: { beta: [REPO], venus: [REPO] }, hubOver: { log: (line: string) => lines.push(line) }, launchOver: over })
  return Object.assign(r, { lines })
}
const instanceSent = (r: Rig) => r.machines.venus!.launches[0]?.modelSelection?.instanceId

describe('a launch onto another machine sends that machine\'s instance for the same account', () => {
  it('translates the picked instance through the account sources', async () => {
    const r = await launching({ accountSources: account([{ machineId: 'beta', instanceId: 'claudeAgent_2' }, { machineId: 'venus', instanceId: 'claudeAgent_jv2' }]) })
    expect((await verb(r, 7, 'start', press)).status).toBe(200)
    expect(instanceSent(r)).toBe('claudeAgent_jv2')
  })

  it('keeps the picked instance on the default machine', async () => {
    const r = await launching({ accountSources: account([{ machineId: 'beta', instanceId: 'claudeAgent_2' }, { machineId: 'venus', instanceId: 'claudeAgent_jv2' }]) })
    expect((await verb(r, 7, 'start', { ...press, environmentId: 'local' })).status).toBe(200)
    expect(r.machines.beta!.launches[0]?.modelSelection?.instanceId).toBe('claudeAgent_2')
  })

  it('falls back to the environment instanceMap when the sources hold no counterpart', async () => {
    const r = await launching({ accountSources: account([]), instanceMaps: (machine: string) => (machine === 'venus' ? { claudeAgent_2: 'claudeAgent_jv2' } : undefined) })
    expect((await verb(r, 7, 'start', press)).status).toBe(200)
    expect(instanceSent(r)).toBe('claudeAgent_jv2')
  })
})

// The owner, 2026-12-03: Team account 1 ran to 100% while the others sat near 70%. The hub picked Ultra by its own id `claudeAgent`, and on the other machine
// `claudeAgent` is Team account 1's instance, so the translation kept the id and the launch ran on Team account 1. The picked id is read on the default machine first.
describe('a picked id that names a different account on the target machine', () => {
  const accounts = async () => [
    { key: 'team-1', label: 'Team account 1', kind: 'claude', points: [], sources: [{ machineId: 'venus', instanceId: 'claudeAgent' }] },
    { key: 'ultra', label: 'Ultra account 1', kind: 'claude', points: [], sources: [{ machineId: 'beta', instanceId: 'claudeAgent' }, { machineId: 'venus', instanceId: 'claudeAgent_alt' }] },
  ]

  it('sends the target machine\'s instance of the account the default machine picked', async () => {
    const r = await launching({ accountSources: accounts })
    expect((await verb(r, 7, 'start', { ...press, modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' } })).status).toBe(200)
    expect(instanceSent(r)).toBe('claudeAgent_alt')
  })

  it('lists the accounts in either order and still sends the picked account\'s instance', async () => {
    const reversed = async () => (await accounts()).reverse()
    const r = await launching({ accountSources: reversed })
    expect((await verb(r, 7, 'start', { ...press, modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' } })).status).toBe(200)
    expect(instanceSent(r)).toBe('claudeAgent_alt')
  })
})

describe('a launch whose instance has no counterpart on the target machine', () => {
  it('logs the miss by instance and machine and sends the picked id, as before', async () => {
    const r = await launching({ accountSources: account([{ machineId: 'beta', instanceId: 'claudeAgent_2' }]) })
    expect((await verb(r, 7, 'start', press)).status).toBe(200)
    expect(instanceSent(r)).toBe('claudeAgent_2')
    expect(r.lines.filter((l) => l.includes('no counterpart'))).toEqual(['launch story:acme/app#7: provider instance "claudeAgent_2" has no counterpart on machine "venus"; it is sent as picked'])
  })
})

// docketship#3822: hub machine ids are hostnames (`Alpha.local`); config environment ids are short (`alpha`). The rig's machines are `beta` and `venus`, so the hostname case is asserted on the
// function serve-live wires into `instanceMaps`, and the rig test sends a launch through that same function.
describe('a machine id that is a hostname finds the environment whose id is its first label', () => {
  const instanceMap = { claudeAgent_2: 'claudeAgent_alpha' }
  const environments = [{ id: 'alpha', instanceMap }]

  it('maps machine Alpha.local to environment alpha', () => {
    expect(environmentInstanceMap(environments, 'Alpha.local')).toEqual(instanceMap)
  })

  it('prefers an exact id match over the first label', () => {
    const exact = { claudeAgent_2: 'exact' }
    expect(environmentInstanceMap([{ id: 'alpha', instanceMap }, { id: 'alpha.local', instanceMap: exact }], 'Alpha.local')).toEqual(exact)
  })

  it('returns nothing for an unknown machine', () => {
    expect(environmentInstanceMap(environments, 'Gamma.local')).toBeUndefined()
  })

  it('sends the mapped instance on a launch wired through that function', async () => {
    const r = await launching({ accountSources: account([]), instanceMaps: (machine: string) => environmentInstanceMap([{ id: 'venus', instanceMap }], machine) })
    expect((await verb(r, 7, 'start', press)).status).toBe(200)
    expect(instanceSent(r)).toBe('claudeAgent_alpha')
  })
})
