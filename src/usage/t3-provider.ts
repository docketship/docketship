// #3353, #3448: T3 keeps a usage snapshot and a signed-in identity for every Claude provider instance it runs (`server.getConfig` `providers[]`). The agent reads it on its machine and
// sends each authenticated instance as an account keyed by identity (`identityKeyOf`); the hub merges every machine's report by that key. docketship never sends
// `server.refreshProviders`: a refresh with `fresh: true` starts a probe, and each probe makes one request to Anthropic's usage endpoint (reqts/usage-sources.md, candidate E).
import type { AccountSource, AccountUsage, UsageProvider, UsageWindow } from './provider.js'

interface T3UsageWindow {
  id: string
  kind: string
  label: string
  usedPercent: number
  resetsAt?: string | undefined
}

/** The fields of a T3 provider snapshot this module reads; `ServerConfigUsageSnapshot['providers'][number]` fits it. */
interface T3ProviderSnapshot {
  instanceId: string
  driver: string
  displayName?: string | undefined
  enabled?: boolean | undefined
  status?: string | undefined
  auth?: { status: string; email?: string | null | undefined; workspaceId?: string | null | undefined; type?: string | null | undefined } | null | undefined
  message?: string | null | undefined
  usageLimits?: { checkedAt?: string | null | undefined; windows: readonly T3UsageWindow[] } | undefined
}

/** A window of a T3 account reading: `UsageWindow` without the `week-allowance` name, which only OpenRouter has. */
type T3Window = UsageWindow & { name: '5h' | '7d' | '7d-model' }

/** One authenticated Claude instance as the agent sends it. `accountKey` holds no part of the email. */
interface T3AccountSample {
  instanceId: string
  accountKey: string
  /** T3's `auth.type`, for example `Claude Team`; null when T3 sent none. */
  plan: string | null
  /** When T3 took the usage snapshot; null for an instance with none. */
  checkedAt: string | null
  windows: T3Window[]
}

/** An instance that is not signed in: its id and T3's message with every email replaced. */
interface SignInProblemSample {
  instanceId: string
  message: string | null
}

/** The owner, 2026-11-25: an enabled T3 provider instance that is no Claude login: its name, T3's state (ready, warning, error) and T3's message with every email replaced. */
interface ProviderSample {
  instanceId: string
  driver: string
  name: string
  status: string | null
  message: string | null
}

/** One machine's read of T3's providers. Holds no email. */
export interface AccountsSample {
  at: string
  machineId?: string | undefined
  accounts: T3AccountSample[]
  signInProblems: SignInProblemSample[]
  /** Every enabled provider besides the Claude logins; absent from an agent that predates it. */
  providers?: ProviderSample[] | undefined
}

/** `five_hour` is the 5-hour window and `seven_day` the 7-day window; any other `weekly` row is a per-model line. Other kinds have no place in the runway. */
function windowOf(w: T3UsageWindow): T3Window | null {
  const resetAt = w.resetsAt ?? null
  if (w.id === 'five_hour') return { name: '5h', usedPct: w.usedPercent, resetAt }
  if (w.id === 'seven_day') return { name: '7d', usedPct: w.usedPercent, resetAt }
  if (w.kind === 'weekly') return { name: '7d-model', label: w.label, usedPct: w.usedPercent, resetAt }
  return null
}

/** T3's message with each `@`-bearing word replaced, since a message can name the email the instance last used. */
const scrubbed = (message: string | null | undefined): string | null => (message === undefined || message === null || message === '' ? null : message.replace(/\S*@\S*/g, '[email]'))

/**
 * The agent's report of T3's Claude instances: each authenticated one with an email becomes an account keyed by `identityKey(email, workspaceId)`, resolving `workspaceId`
 * from T3's `auth.workspaceId`, else `workspaceIdOf(instanceId)` (from the instance's `homePath/.claude.json` `organizationUuid`), else `auth.type`, else `''`.
 * Every unauthenticated or email-less `claudeAgent` instance is a sign-in problem. Every other enabled instance is a provider (the owner, 2026-11-25).
 */
export function accountsSampleOf(input: {
  providers: readonly T3ProviderSnapshot[]
  machineId: string
  at: Date
  identityKey: (email: string, workspaceId: string) => string
  workspaceIdOf?: (instanceId: string) => string | undefined
}): AccountsSample {
  const accounts: T3AccountSample[] = []
  const signInProblems: SignInProblemSample[] = []
  const providers: ProviderSample[] = []
  for (const p of input.providers) {
    if (p.driver !== 'claudeAgent') {
      if (p.enabled !== false) providers.push({ instanceId: p.instanceId, driver: p.driver, name: p.displayName ?? p.driver, status: p.status ?? null, message: scrubbed(p.message) })
      continue
    }
    const email = p.auth?.email
    if (p.auth?.status !== 'authenticated' || !email) {
      signInProblems.push({ instanceId: p.instanceId, message: scrubbed(p.message) })
      continue
    }
    const workspaceId = p.auth.workspaceId || input.workspaceIdOf?.(p.instanceId) || p.auth.type || ''
    accounts.push({
      instanceId: p.instanceId,
      accountKey: input.identityKey(email, workspaceId),
      plan: p.auth.type ?? null,
      checkedAt: p.usageLimits?.checkedAt ?? null,
      windows: (p.usageLimits?.windows ?? []).flatMap((w) => windowOf(w) ?? []),
    })
  }
  return { at: input.at.toISOString(), machineId: input.machineId, accounts, signInProblems, providers }
}

interface Candidate {
  machineId: string
  sample: T3AccountSample
  reportedAt: number
}

const checkedAtMs = (sample: T3AccountSample): number => (sample.checkedAt === null ? Number.NEGATIVE_INFINITY : Date.parse(sample.checkedAt))

/** `Claude Ultra` reads `Ultra`; no plan reads `Claude`. */
const planName = (plan: string | null): string => plan?.replace(/^Claude\s+/i, '').trim() || 'Claude'

interface T3UsageProviderDeps {
  /** Each machine's newest report, by machine id. */
  reports: () => ReadonlyMap<string, AccountsSample>
  /** The hub's `usage.aliases`: an account key to its name. */
  aliases?: Readonly<Record<string, string>>
}

/**
 * The accounts of every machine's report, one per account key. An account read by several instances takes the window set with the newest `checkedAt` (an instance with none loses to one
 * with some; a tie goes to the newer report, then to the machine id), and records every machine and instance that read it, the winner first. A label is the alias for the key, else
 * `<plan> account <n>` with n counting the accounts of that plan in key order.
 */
export function createT3UsageProvider(deps: T3UsageProviderDeps): UsageProvider {
  return {
    async sample(): Promise<AccountUsage[]> {
      const byKey = new Map<string, Candidate[]>()
      for (const [machineId, report] of deps.reports()) {
        const reportedAt = Date.parse(report.at)
        for (const sample of report.accounts) byKey.set(sample.accountKey, [...(byKey.get(sample.accountKey) ?? []), { machineId, sample, reportedAt }])
      }
      const ranked = [...byKey.entries()].map(([key, candidates]) => ({
        key,
        candidates: [...candidates].sort((a, b) => checkedAtMs(b.sample) - checkedAtMs(a.sample) || b.reportedAt - a.reportedAt || a.machineId.localeCompare(b.machineId)),
      }))
      const planOf = (candidates: readonly Candidate[]): string => planName(candidates.find((c) => c.sample.plan !== null)?.sample.plan ?? null)
      const seen = new Map<string, number>()
      return ranked
        .sort((a, b) => a.key.localeCompare(b.key))
        .map(({ key, candidates }): AccountUsage => {
          const plan = planOf(candidates)
          const n = (seen.get(plan) ?? 0) + 1
          seen.set(plan, n)
          const winner = candidates[0] as Candidate
          const sources: AccountSource[] = candidates.map((c) => ({ machineId: c.machineId, instanceId: c.sample.instanceId }))
          return { key, label: deps.aliases?.[key] ?? `${plan} account ${n}`, kind: 'claude-subscription', windows: winner.sample.windows, sources }
        })
    },
  }
}

/** Every machine's sign-in problems, ordered by machine and instance id. */
export function signInProblemsOf(reports: ReadonlyMap<string, AccountsSample>): Array<{ machineId: string; instanceId: string; message: string | null }> {
  return [...reports.entries()]
    .flatMap(([machineId, report]) => report.signInProblems.map((p) => ({ machineId, instanceId: p.instanceId, message: p.message })))
    .sort((a, b) => a.machineId.localeCompare(b.machineId) || a.instanceId.localeCompare(b.instanceId))
}
