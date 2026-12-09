// docketship#2161: the hub reads the bridges' shared `autostart:repos` pref through the real ledger read (`createHubLedger(...).refresh()` over a store), not an injected function.
import { describe, expect, it } from 'vitest'
import { createHubLedger } from '../../../packages/hub/src/ledger-sync.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'

const ledgerOver = (store: ReturnType<typeof createMemoryStateStore>) => createHubLedger({ shared: store, reported: () => [], reportedVersion: () => 0, warn: () => undefined })

describe('hub ledger autostart:repos (docketship#2161)', () => {
  it('reads null when the pref is unset', async () => {
    const ledger = ledgerOver(createMemoryStateStore())
    await ledger.refresh()
    expect(ledger.autostartRepos()).toBeNull()
  })

  it('reads the allowlist lowercase when the pref is set, and moves the version when it changes', async () => {
    const store = createMemoryStateStore()
    const ledger = ledgerOver(store)
    await ledger.refresh()
    const before = ledger.version()
    await store.putRecords('prefs', { 'autostart:repos': { value: JSON.stringify(['Acme/App', 'beta/thing']) } })
    await ledger.refresh()
    expect(ledger.autostartRepos()).toEqual(['acme/app', 'beta/thing'])
    expect(ledger.version()).not.toBe(before)
  })

  it('keeps the ledger version when the same value is written again', async () => {
    const store = createMemoryStateStore()
    const ledger = ledgerOver(store)
    const value = JSON.stringify(['acme/app'])
    await store.putRecords('prefs', { 'autostart:repos': { value } })
    await ledger.refresh()
    const version = ledger.version()
    await store.putRecords('prefs', { 'autostart:repos': { value } })
    await ledger.refresh()
    expect(ledger.autostartRepos()).toEqual(['acme/app'])
    expect(ledger.version()).toBe(version)
  })
})
