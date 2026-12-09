// docketship#4943: model-select reads the hub's stored usage readings first and falls back to `claude-swap list`.
import { describe, expect, it } from 'vitest'
import { selectModel, selectionLine } from '../../src/model-select/index.js'
import type { StoredAccountUsage } from '../../src/usage/store.js'

const NOW = Date.parse('2026-11-30T12:00:00Z')
const HOUR = 3_600_000

const reading = (key: string, instanceId: string, five: number, seven: number, lastAt: number, machineId = 'host-a'): StoredAccountUsage => ({
  key,
  label: key,
  kind: 'claude-subscription',
  points: [{ at: lastAt, lastAt, windows: [{ name: '5h', usedPct: five, resetAt: null }, { name: '7d', usedPct: seven, resetAt: null }] }],
  sources: [{ machineId, instanceId }],
})

// The claude-swap list is stale: a@x reads 11% there, 80% on the hub.
const STALE_SWAP = `Accounts:
  1: a@x [Org] (active)
     └ 7d:   11%   resets Oct 24 07:59
  2: b@y [Example-org Energy]
     └ 7d:   40%   resets Oct 22 16:00
`
const MAP = { 'a@x': 'claudeAgent', 'b@y': 'claudeAgent_example-org' }

const deps = (hub: readonly StoredAccountUsage[] | undefined, swapCalls: { n: number } = { n: 0 }) => ({
  env: {},
  fetch: (async () => new Response('', { status: 500 })) as unknown as typeof fetch,
  runSwap: async () => {
    swapCalls.n += 1
    return STALE_SWAP
  },
  issueText: async () => ({ title: 't', body: 'Triage: Standard' }),
  accountInstances: MAP,
  now: () => NOW,
  ...(hub === undefined ? {} : { hubUsage: () => hub }),
})
const input = { repo: 'o/r', number: 1, title: 't' }

describe('selectModel hub usage (#4943)', () => {
  it('treats an account at 80% on the hub and 11% in claude-swap as over the threshold', async () => {
    const hub = [reading('acct-1', 'claudeAgent', 5, 80, NOW - 5 * 60_000), reading('acct-2', 'claudeAgent_example-org', 5, 40, NOW - 5 * 60_000)]
    const calls = { n: 0 }
    const sel = await selectModel(deps(hub, calls), input)
    expect(sel.usageSource).toBe('hub')
    expect(sel.percents).toEqual([80, 40])
    expect(sel.lane).toBe('claude')
    expect(sel.modelSelection.instanceId).toBe('claudeAgent_example-org')
    expect(calls.n).toBe(0)
  })
  it('takes the openrouter lane when every hub account is over the threshold', async () => {
    const hub = [reading('acct-1', 'claudeAgent', 5, 80, NOW - 60_000)]
    const sel = await selectModel({ ...deps(hub), config: { overflow: true } }, input)
    expect(sel.usageSource).toBe('hub')
    expect(sel.lane).toBe('openrouter')
  })
  it('decides by the 5-hour window too: an account at 100% in its 5h window is out', async () => {
    const hub = [reading('acct-1', 'claudeAgent', 100, 10, NOW - 60_000), reading('acct-2', 'claudeAgent_example-org', 5, 60, NOW - 60_000)]
    const sel = await selectModel(deps(hub), input)
    expect(sel.modelSelection.instanceId).toBe('claudeAgent_example-org')
  })
  it('picks the source for the launching machine when one matches', async () => {
    const both: StoredAccountUsage = { ...reading('acct-1', 'hostAInstance', 5, 10, NOW - 60_000), sources: [{ machineId: 'host-a', instanceId: 'hostAInstance' }, { machineId: 'host-b', instanceId: 'hostBInstance' }] }
    const sel = await selectModel({ ...deps([both]), machineId: 'host-b' }, input)
    expect(sel.modelSelection.instanceId).toBe('hostBInstance')
  })
  it('falls back to claude-swap when the newest hub reading is over an hour old', async () => {
    const hub = [reading('acct-1', 'claudeAgent', 5, 80, NOW - 2 * HOUR)]
    const calls = { n: 0 }
    const sel = await selectModel(deps(hub, calls), input)
    expect(sel.usageSource).toBe('claude-swap')
    expect(calls.n).toBe(1)
    expect(sel.percents).toEqual([11, 40])
  })
  it('falls back to claude-swap when the hub holds no reading', async () => {
    const sel = await selectModel(deps([]), input)
    expect(sel.usageSource).toBe('claude-swap')
    expect(sel.percents).toEqual([11, 40])
  })
  it('falls back to claude-swap when no hub usage dep is wired', async () => {
    const sel = await selectModel(deps(undefined), input)
    expect(sel.usageSource).toBe('claude-swap')
  })
  it('ignores an openrouter reading', async () => {
    const or: StoredAccountUsage = { ...reading('k', 'x', 0, 0, NOW), kind: 'openrouter' }
    const sel = await selectModel(deps([or]), input)
    expect(sel.usageSource).toBe('claude-swap')
  })
  it('names the usage source beside percents= in the log line', async () => {
    const hub = [reading('acct-1', 'claudeAgent', 5, 80, NOW - 60_000)]
    expect(selectionLine('t1', await selectModel(deps(hub), input))).toMatch(/percents=80 usage_source=hub /)
    expect(selectionLine('t2', await selectModel(deps([]), input))).toMatch(/percents=11,40 usage_source=claude-swap /)
  })
  it('uses each hub account\'s decaying launchCap when present so off-hours accounts near reset stay on the Claude lane', async () => {
    // Account is at 94% (above static threshold 90), but its decayed launchCap is 98 right before an off-hours reset.
    const hub: StoredAccountUsage[] = [{ ...reading('acct-1', 'claudeAgent', 5, 94, NOW - 60_000), launchCap: 98 }]
    const sel = await selectModel({ ...deps(hub), config: { threshold: 90, overflow: true } }, input)
    expect(sel.usageSource).toBe('hub')
    expect(sel.lane).toBe('claude')
    expect(sel.modelSelection.instanceId).toBe('claudeAgent')
  })
})
