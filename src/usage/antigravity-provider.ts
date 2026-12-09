// Pure parser for `agy usage --json` and the hub's Antigravity usage provider. Each quota group (`Gemini Models`, `Claude and GPT models`) becomes one `antigravity`
// account with its 7-day and 5-hour windows, merged across machines by salted key.
import type { AccountSource, AccountUsage, UsageProvider, UsageWindow } from './provider.js'

type AntigravityWindow = UsageWindow & { name: '5h' | '7d' }

/** One parsed quota group from `agy usage --json`, before hashing its group id. */
interface ParsedAntigravityGroup {
  groupId: string
  label: string
  windows: AntigravityWindow[]
}

/** One Antigravity quota group as an agent reports it, keyed by `antigravityKeyOf(groupId, salt)`. */
interface AntigravityGroupSample {
  accountKey: string
  groupId: string
  label: string
  windows: AntigravityWindow[]
}

/** One machine's read of `agy usage --json`. */
interface AntigravitySample {
  at: string
  machineId?: string | undefined
  groups: AntigravityGroupSample[]
}

interface RawAgyBucket {
  id?: unknown
  window?: unknown
  remaining_fraction?: unknown
  reset_time?: unknown
}

interface RawAgyGroup {
  name?: unknown
  buckets?: unknown
}

const round1 = (n: number): number => Math.round(n * 10) / 10

function groupMeta(name: string, buckets: readonly RawAgyBucket[]): { groupId: string; label: string } {
  const ids = buckets.map((b) => (typeof b.id === 'string' ? b.id.toLowerCase() : ''))
  if (ids.some((id) => id.startsWith('gemini-')) || /gemini/i.test(name)) return { groupId: 'gemini', label: 'Agy Gemini' }
  if (ids.some((id) => id.startsWith('3p-')) || /claude|gpt|\b3p\b/i.test(name)) return { groupId: '3p', label: 'Agy 3P' }
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'default'
  return { groupId: slug, label: `Agy ${name.trim() || slug}` }
}

function windowOf(bucket: RawAgyBucket): AntigravityWindow | null {
  const name: '7d' | '5h' | null = bucket.window === 'weekly' ? '7d' : bucket.window === '5h' ? '5h' : null
  if (name === null || typeof bucket.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction)) return null
  const usedPct = round1(Math.max(0, Math.min(100, (1 - bucket.remaining_fraction) * 100)))
  const rawReset = typeof bucket.reset_time === 'string' ? bucket.reset_time : null
  // `agy usage --json` reports `1970-01-01T00:00:00Z` for a bucket that has not started a window yet.
  const resetMs = rawReset === null ? NaN : Date.parse(rawReset)
  const resetAt = Number.isFinite(resetMs) && resetMs > 0 ? rawReset : null
  return { name, usedPct, resetAt }
}

/** Parses the stdout of `agy usage --json` into one entry per quota group that carries at least one `7d` or `5h` bucket. */
export function parseAgyUsageJson(stdout: string): ParsedAntigravityGroup[] {
  const parsed: unknown = JSON.parse(stdout)
  if (typeof parsed !== 'object' || parsed === null) return []
  const command = (parsed as { command?: unknown }).command
  if (typeof command !== 'object' || command === null) return []
  const data = (command as { data?: unknown }).data
  if (typeof data !== 'object' || data === null) return []
  const groups = (data as { groups?: unknown }).groups
  if (!Array.isArray(groups)) return []
  const out: ParsedAntigravityGroup[] = []
  for (const item of groups) {
    if (typeof item !== 'object' || item === null) continue
    const raw = item as RawAgyGroup
    const name = typeof raw.name === 'string' ? raw.name : ''
    const buckets = Array.isArray(raw.buckets) ? (raw.buckets as RawAgyBucket[]) : []
    const windows = buckets.flatMap((b) => windowOf(b) ?? [])
    if (windows.length === 0) continue
    const { groupId, label } = groupMeta(name, buckets)
    out.push({ groupId, label, windows })
  }
  return out
}

interface Candidate {
  machineId: string
  group: AntigravityGroupSample
  reportedAt: number
}

interface AntigravityUsageProviderDeps {
  /** Each machine's newest Antigravity report, by machine id. */
  reports: () => ReadonlyMap<string, AntigravitySample>
  /** The hub's `usage.aliases`: an account key to its name. */
  aliases?: Readonly<Record<string, string>>
}

/**
 * The Antigravity quota pools from every machine's report, one per account key. A pool read by several machines takes the newest report (tie-broken by machine id) and records
 * every machine that read it with `instanceId: 'antigravity'`, winner first.
 */
export function createAntigravityUsageProvider(deps: AntigravityUsageProviderDeps): UsageProvider {
  return {
    async sample(): Promise<AccountUsage[]> {
      const byKey = new Map<string, Candidate[]>()
      for (const [machineId, report] of deps.reports()) {
        const reportedAt = Date.parse(report.at)
        for (const group of report.groups) byKey.set(group.accountKey, [...(byKey.get(group.accountKey) ?? []), { machineId, group, reportedAt }])
      }
      return [...byKey.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, candidates]): AccountUsage => {
          const ordered = [...candidates].sort((a, b) => b.reportedAt - a.reportedAt || a.machineId.localeCompare(b.machineId))
          const winner = ordered[0] as Candidate
          const sources: AccountSource[] = ordered.map((c) => ({ machineId: c.machineId, instanceId: 'antigravity' }))
          return { key, label: deps.aliases?.[key] ?? winner.group.label, kind: 'antigravity', windows: winner.group.windows, sources }
        })
    },
  }
}
