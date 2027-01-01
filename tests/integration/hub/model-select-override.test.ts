// docketship#3779: the live hub's selector (`launchOptionsOf`, the function `hub serve` builds `launch` with) reads the Settings override saved in `settings:model-select`
// on every pick, layered over config.json's `modelSelect`. Each test saves the override through the hub's own `model-select:save`, then presses an autostart.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { launchOptionsOf, registryProjects } from '../../../packages/hub/src/serve-live.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { REPO, rig, stopRigs, verb, type Rig } from '../../helpers/hub-rig.js'
import { testConfig } from '../../helpers/config.js'
import { tmpDir } from '../../helpers/tmp.js'

vi.setConfig({ testTimeout: 30_000 })
afterEach(stopRigs)
// No TYPESAFE_API_KEY: the pick takes its tier from the Triage rule and never calls Jev.
beforeEach(() => vi.stubEnv('TYPESAFE_API_KEY', ''))

const models = ['claude-sonnet-5-5', 'claude-opus-5-5'].map((model) => ({ model, label: model }))
const providers = [
  { instanceId: 'claudeAgent', label: 'Claude', models },
  { instanceId: 'claudeAgent_b', label: 'Claude (b)', models },
]
const OPUS_A = { instanceId: 'claudeAgent', model: 'claude-opus-5-5' }
const everyTier = (cell: { instanceId: string; model: string }) => ({ menial: { claude: cell }, daily: { claude: cell }, deep: { claude: cell } })

/** claude-swap list stdout: a@example.com at 80% of its 7-day window, b@example.com at 20%. */
const SWAP_LIST = 'Accounts:\n  1: a@example.com (active)\n     ├ 7d:     80%   resets Nov 20 07:00\n  2: b@example.com\n     ├ 7d:     20%   resets Nov 21 07:00\n'

async function live(runSwap: () => Promise<string> = async () => SWAP_LIST): Promise<Rig> {
  const dir = tmpDir('hub-model-select-')
  const checkout = join(dir, 'app')
  mkdirSync(checkout, { recursive: true })
  const registryPath = join(dir, 'projects.json')
  writeFileSync(registryPath, JSON.stringify([{ name: 'app', dir: checkout, tracker: `github ${REPO}`, parent: 'fable' }]))
  const t3CacheDir = join(dir, 't3-caches')
  mkdirSync(t3CacheDir)
  const config = testConfig({ registryPath, providers, t3CacheDir, default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' }, runtimeMode: 'full-access', interactionMode: 'default', baseBranch: 'develop' } })
  const store = createMemoryStateStore()
  return rig({ store, launch: launchOptionsOf(config, registryProjects(config, () => undefined), 'beta', { store, runSwap }).launch })
}

const save = (r: Rig, body: unknown): Promise<Response> => fetch(`${r.hub.url}/api/limits/model-select:save`, { method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

describe('the live hub selector reads the saved model-select override (#3779)', () => {
  it('an autostart launches the cell of an override saved through the hub', async () => {
    const r = await live()
    expect((await save(r, { table: everyTier(OPUS_A) })).status).toBe(200)
    const res = await verb(r, 7, 'start', { autostart: true })
    expect(res.status, await res.clone().text()).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject(OPUS_A)
  })

  it('an autostart launches on the account with the most 7-day room when the saved override maps two accounts', async () => {
    const r = await live()
    expect((await save(r, { table: everyTier(OPUS_A), accounts: { 'a@example.com': 'claudeAgent', 'b@example.com': 'claudeAgent_b' } })).status).toBe(200)
    const res = await verb(r, 7, 'start', { autostart: true })
    expect(res.status, await res.clone().text()).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject({ instanceId: 'claudeAgent_b', model: 'claude-opus-5-5' })
  })

  it('an any-account cell with an empty account map logs a note naming the empty map and launches on the config default', async () => {
    const r = await live()
    expect((await save(r, { table: everyTier({ instanceId: 'any-account', model: 'claude-opus-5-5' }) })).status).toBe(200)
    const res = await verb(r, 7, 'start', { autostart: true })
    expect(res.status, await res.clone().text()).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject({ instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' })
    expect(r.logs.some((line) => line.startsWith('model-select ') && /account map is empty/.test(line))).toBe(true)
  })
})

// docketship#3784: the hub's "Any Claude subscription" entry lists the accounts of the saved override's `accounts` map, since T3's provider caches no longer carry `auth.email`.
describe('the live hub lists Any Claude subscription from the saved override accounts map (#3784)', () => {
  beforeEach(() => {
    // `claudeSwapOnPath` gates the entry on a `claude-swap` file in a PATH directory; the fake is never run.
    const bin = tmpDir('hub-swap-bin-')
    writeFileSync(join(bin, 'claude-swap'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(bin, 'claude-swap'), 0o755)
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`)
  })

  const providerIds = async (r: Rig): Promise<string[]> => {
    const res = await fetch(`${r.hub.url}/api/limits/providers`, { headers: { Authorization: 'Bearer test-token' } })
    expect(res.status, await res.clone().text()).toBe(200)
    return ((await res.json()) as { providers: Array<{ instanceId: string }> }).providers.map((p) => p.instanceId)
  }

  it('lists Any Claude subscription when the saved override maps accounts and the T3 cache map is empty', async () => {
    const r = await live()
    expect((await save(r, { table: everyTier(OPUS_A), accounts: { 'a@example.com': 'claudeAgent', 'b@example.com': 'claudeAgent_b' } })).status).toBe(200)
    expect(await providerIds(r)).toEqual(['any-account', 'claudeAgent', 'claudeAgent_b'])
  })

  it('lists no Any Claude subscription when the saved override has no accounts map and the T3 cache map is empty', async () => {
    const r = await live()
    expect((await save(r, { table: everyTier(OPUS_A) })).status).toBe(200)
    expect(await providerIds(r)).toEqual(['claudeAgent', 'claudeAgent_b'])
  })
})
