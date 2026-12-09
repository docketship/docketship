// docketship#4108: a repo with `sandbox: container` launches its start and fix threads with the choice sent to the agent and recorded in the launch record's args;
// a Retry repeats the recorded choice. A repo with no key sends nothing and records nothing. The rig's agents are fakes.
import { afterEach, describe, expect, it } from 'vitest'
import { keyOf, rig, stopRigs, verb, type Rig } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

const policyOf = (sandbox: 'container' | undefined) => () => ({ merge: false, risk: 'low', decide: 'guess' as const, ...(sandbox === undefined ? {} : { sandbox }) })
const local = { environmentId: 'local' }
const argsOf = async (r: Rig, story: number): Promise<{ sandbox?: string } | undefined> => ((await r.ledger.getAllRecords('launch'))[keyOf(story)] as { args?: { sandbox?: string } } | undefined)?.args

describe('docketship#4108: a Start for a repo with sandbox: container', () => {
  it('sends sandbox: container to the agent and records it in the launch record’s args', async () => {
    const r = await rig({ launchOver: { repoPolicy: policyOf('container') } })
    expect((await verb(r, 7, 'start', local)).status).toBe(200)
    expect(r.machines.beta!.launches[0]?.sandbox).toBe('container')
    expect(await argsOf(r, 7)).toMatchObject({ sandbox: 'container' })
  })

  it('a Retry repeats the recorded choice even when the policy no longer names it', async () => {
    const r = await rig({ launchOver: { repoPolicy: policyOf('container') } })
    r.machines.beta!.answer = (_command, n) => (n === 1 ? { error: { code: 'internal', message: 'worktree failed' } } : { threadId: `thr-retry-${n}` })
    expect((await verb(r, 7, 'start', local)).status).not.toBe(200)
    expect(await argsOf(r, 7)).toMatchObject({ sandbox: 'container' })
    // The repo drops the key between the failure and the retry.
    const dropped = await rig({ store: r.raw, launchOver: { repoPolicy: policyOf(undefined) } })
    expect((await verb(dropped, 7, 'start', local)).status).toBe(200)
    expect(dropped.machines.beta!.launches[0]?.sandbox).toBe('container')
  })
})

describe('docketship#4108: a Start for a repo with no sandbox key', () => {
  it('sends no sandbox and records none', async () => {
    const r = await rig({ launchOver: { repoPolicy: policyOf(undefined) } })
    expect((await verb(r, 7, 'start', local)).status).toBe(200)
    const sent = r.machines.beta!.launches[0]
    expect(sent).toBeDefined()
    expect('sandbox' in (sent ?? {})).toBe(false)
    expect((await argsOf(r, 7)) ?? {}).not.toHaveProperty('sandbox')
  })

  it('a hub with no policy reader launches as before', async () => {
    const r = await rig()
    expect((await verb(r, 7, 'start', local)).status).toBe(200)
    expect('sandbox' in (r.machines.beta!.launches[0] ?? {})).toBe(false)
  })
})

describe('docketship#4108: a launch that is not a start or fix', () => {
  it('a review launch for a sandbox repo sends no sandbox', async () => {
    const r = await rig({ launchOver: { repoPolicy: policyOf('container') } })
    const response = await verb(r, 7, 'review', local)
    // A review needs its own row state; when the rig's row refuses it, no launch went out either, which is the same assertion.
    expect(r.machines.beta!.launches.some((l) => l.sandbox !== undefined)).toBe(false)
    expect([200, 409, 400]).toContain(response.status)
  })
})
