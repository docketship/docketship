// #3314: one pass over the usage providers: sample each, record what they read. With no provider, or none that holds an account, the pass logs one line and stores nothing.
import type { AccountUsage, UsageProvider } from './provider.js'
import type { UsageStore } from './store.js'

interface CollectUsageDeps {
  /** The providers to sample. A function is read at the start of each pass, for a provider that exists only once it has something to read (the hub's `cswap` provider after its first agent report). */
  providers: readonly UsageProvider[] | (() => readonly UsageProvider[])

  store: UsageStore
  now: () => Date
  log: (line: string) => void
}

/** The pass as a function; `at` is when the readings were taken (default: now). It logs the line again only after a pass that read an account since the last logged one. */
export function collectUsage(deps: CollectUsageDeps): (at?: Date) => Promise<void> {
  let quiet = false
  return async (at) => {
    const now = deps.now()
    const providers = typeof deps.providers === 'function' ? deps.providers() : deps.providers
    const accounts: AccountUsage[] = (await Promise.all(providers.map((p) => p.sample()))).flat()
    if (accounts.length === 0) {
      if (!quiet) deps.log(providers.length === 0 ? 'usage: no usage provider is configured, so the hub keeps no account readings' : 'usage: no usage provider holds an account reading yet')
      quiet = true
      return
    }
    quiet = false
    await deps.store.record(accounts, at ?? now, now)
  }
}
