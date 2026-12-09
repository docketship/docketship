// docketship#2982: the two feeds behind the pace chips of `GET /api/env` that the mirror does not hold. `mergedAt` is when each PR merged into a repo's default branch (`gh pr list --state merged`), and `ciRuns` is how long each
// default-branch workflow run took (`gh run list`). Both read through the hub's `gh` runner. Each repo is read at most once per window (the backfill's staleness limit) on the first request after the window lapses; no timer runs.
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { MirrorMeta } from '../../../src/github-mirror/types.ts'
import { errorMessage } from '../../../src/util/errors.ts'

const DAY_MS = 86_400_000
/** The days the chips look back over: yesterday's count against the 14 days before it, and two weekly CI medians. */
const LOOKBACK_DAYS = 16
const READ_LIMIT = '1000'

export interface EnvFeedDeps {
  gh: Pick<GitHubPort, 'run'>
  /** The repos the hub serves. */
  repos(): readonly string[]
  /** A repo's default branch from the mirror; null when the mirror has not read the repo yet. */
  defaultBranch(repo: string): Promise<string | null>
  now(): Date
  /** A repo is read again only after this many milliseconds. */
  windowMs: number
  warn(message: string): void
}

export interface EnvCiRunFact {
  repo: string
  startedAt: string
  durationMs: number
}

/** docketship#5083: one PR merge with its repo, the feed behind the By repo sparklines and the Moving chart. */
export interface EnvMergeFact {
  repo: string
  at: string
}

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

export function createEnvFeeds(deps: EnvFeedDeps): { mergedAt: (at: Date) => Promise<string[]>; mergedByRepo: (at: Date) => Promise<EnvMergeFact[]>; ciRuns: (at: Date) => Promise<EnvCiRunFact[]> } {
  const windowed = <T>(kind: string, read: (repo: string, branch: string, since: string) => Promise<T[]>): ((at: Date) => Promise<T[]>) => {
    const held = new Map<string, { at: number; value: Promise<T[]> }>()
    const one = (repo: string, at: Date): Promise<T[]> => {
      const key = repo.toLowerCase()
      const cached = held.get(key)
      if (cached !== undefined && at.getTime() - cached.at < deps.windowMs) return cached.value
      const value = (async (): Promise<T[]> => {
        try {
          const branch = await deps.defaultBranch(repo)
          if (branch === null) {
            held.delete(key)
            return []
          }
          return await read(repo, branch, isoDay(at.getTime() - LOOKBACK_DAYS * DAY_MS))
        } catch (error) {
          deps.warn(`hub: the ${kind} read of ${repo} failed: ${errorMessage(error)}`)
          return []
        }
      })()
      held.set(key, { at: at.getTime(), value })
      return value
    }
    return async (at) => (await Promise.all(deps.repos().map((repo) => one(repo, at)))).flat()
  }

  // One read per repo and window serves both: the merges chip takes the times, the series takes the times with their repo.
  const mergedByRepo = windowed<EnvMergeFact>('merge-time', async (repo, branch, since) => {
    const out = await deps.gh.run(['pr', 'list', '--repo', repo, '--state', 'merged', '--base', branch, '--search', `merged:>=${since}`, '--limit', READ_LIMIT, '--json', 'mergedAt'], { repo })
    return (JSON.parse(out.stdout) as Array<{ mergedAt: string | null }>).flatMap((pr) => (pr.mergedAt === null ? [] : [{ repo, at: pr.mergedAt }]))
  })
  const mergedAt = async (at: Date): Promise<string[]> => (await mergedByRepo(at)).map((m) => m.at)

  const ciRuns = windowed<EnvCiRunFact>('CI run-time', async (repo, branch, since) => {
    const out = await deps.gh.run(['run', 'list', '--repo', repo, '--branch', branch, '--status', 'completed', '--created', `>=${since}`, '--limit', READ_LIMIT, '--json', 'startedAt,updatedAt,conclusion'], { repo })
    const runs = JSON.parse(out.stdout) as Array<{ startedAt: string; updatedAt: string; conclusion: string }>
    return runs.flatMap((run) => {
      const durationMs = Date.parse(run.updatedAt) - Date.parse(run.startedAt)
      return run.conclusion === 'success' && durationMs >= 0 ? [{ repo, startedAt: run.startedAt, durationMs }] : []
    })
  })

  return { mergedAt, mergedByRepo, ciRuns }
}

/** docketship#3489: the sha of the `develop` entry in a repo's mirror meta (`ext.branches`, written by each work read); null when the meta holds none. */
export function developHeadOf(meta: Pick<MirrorMeta, 'ext'> | null): string | null {
  const branches = meta?.ext?.branches
  if (!Array.isArray(branches)) return null
  for (const branch of branches as unknown[]) {
    if (typeof branch === 'object' && branch !== null && 'name' in branch && branch.name === 'develop' && 'sha' in branch && typeof branch.sha === 'string' && branch.sha !== '') return branch.sha
  }
  return null
}
