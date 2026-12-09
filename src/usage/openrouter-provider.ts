// docketship#3448: the `openrouter` usage provider. One account per OpenRouter key, keyed by a salted hash of the key's identity (`GET /api/v1/key`: its label and workspace id), so a key
// two machines read is one account and a second key is a second one. Its one window, `week-allowance`, holds the share of the week's allowance spent.
// docketship#3460: a key that only an agent's machine holds reaches the hub as an already-hashed `reported` key; a key the hub and an agent both read is one account holding the newer reading.
import { openRouterKeyOf } from '../tokens/account-key.js'
import type { AccountUsage, UsageProvider } from './provider.js'

/** One OpenRouter key's week so far. `keyId` is the raw identity of the key; it is hashed before anything is stored. */
export interface OpenRouterKeyReading {
  keyId: string
  spendUsd: number
  remainingUsd: number
  resetsAt: string | null
}

/** docketship#3460: a key an agent read, hashed on the agent with the hub's salt; `at` is when the agent took the reading (epoch milliseconds). */
export interface ReportedOpenRouterKey {
  accountKey: string
  spendUsd: number
  remainingUsd: number
  resetsAt: string | null
  at: number
}

interface OpenRouterUsageProviderDeps {
  keys: () => Promise<readonly OpenRouterKeyReading[]>
  /** The keys the agents last reported, one entry per key and machine. Absent: the hub's own `keys` only. */
  reported?: () => readonly ReportedOpenRouterKey[]
  /** The clock; stamps the hub's own readings so a newer agent report wins over an older hub read and the reverse. Default `Date.now`. */
  now?: () => number
  /** The hub's usage salt. */
  salt: () => Promise<string>
  /** The hub's `usage.aliases`: an account key to its name. */
  aliases?: Readonly<Record<string, string>>
  log?: (line: string) => void
}

const round2 = (n: number): number => Math.round(n * 100) / 100

export function createOpenRouterUsageProvider(deps: OpenRouterUsageProviderDeps): UsageProvider {
  return {
    async sample(): Promise<AccountUsage[]> {
      // A failed hub read leaves the agents' reported keys in place (#3460).
      let readings: readonly OpenRouterKeyReading[] = []
      let salt = ''
      try {
        ;[readings, salt] = await Promise.all([deps.keys(), deps.salt()])
      } catch (error) {
        readings = []
        deps.log?.(`usage: the openrouter provider could not read the key: ${error instanceof Error ? error.message : String(error)}`)
      }
      const at = (deps.now ?? Date.now)()
      const byKey = new Map<string, ReportedOpenRouterKey>()
      const keep = (r: ReportedOpenRouterKey): void => {
        const held = byKey.get(r.accountKey)
        if (held === undefined || r.at >= held.at) byKey.set(r.accountKey, r)
      }
      for (const r of deps.reported?.() ?? []) keep(r)
      for (const r of readings) keep({ accountKey: openRouterKeyOf(r.keyId, salt), spendUsd: r.spendUsd, remainingUsd: r.remainingUsd, resetsAt: r.resetsAt, at })
      return [...byKey.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, r], i): AccountUsage => {
          const allowance = r.spendUsd + r.remainingUsd
          return {
            key,
            label: deps.aliases?.[key] ?? `OpenRouter account ${i + 1}`,
            kind: 'openrouter',
            windows: [{ name: 'week-allowance', usedPct: allowance > 0 ? round2((r.spendUsd / allowance) * 100) : 0, resetAt: r.resetsAt }],
            spendUsd: r.spendUsd,
            remainingUsd: r.remainingUsd,
          }
        })
    },
  }
}
