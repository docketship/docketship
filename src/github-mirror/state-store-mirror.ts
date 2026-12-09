// #1135: the `MirrorStore` over the shared `StateStore` (sqlite first, memory for tests). The component core never
// imports a backend: this adapter speaks the four storage-neutral interfaces in `src/state/state-store.ts`.
import { LOG_FROM_START, type StateStore } from '../state/state-store.js'
import { newestIssueUpdate, type MirrorStore } from './store.js'
import type { MirrorChange, MirrorIssue, MirrorMeta, MirrorPr } from './types.js'

/** The subset of `StateStore` the adapter needs; a sqlite store, the memory store or a future backend all satisfy it. */
type MirrorStateStore = Pick<StateStore, 'putRecords' | 'deleteRecords' | 'getRecords' | 'getAllRecords' | 'get' | 'set' | 'append' | 'readAfter'>

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

const isArray = Array.isArray

export function issueOf(value: unknown): MirrorIssue | null {
  return isRecord(value) && typeof value.number === 'number' && typeof value.title === 'string' && (value.state === 'open' || value.state === 'closed') && isArray(value.labels) && isArray(value.comments)
    ? (value as unknown as MirrorIssue)
    : null
}

export function prOf(value: unknown): MirrorPr | null {
  return isRecord(value) && typeof value.number === 'number' && typeof value.title === 'string' && (value.state === 'open' || value.state === 'closed' || value.state === 'merged') && isArray(value.labels) && typeof value.checks === 'string' // storage shape guard, not a head read
    ? (value as unknown as MirrorPr)
    : null
}

export function metaOf(value: unknown): MirrorMeta | null {
  return isRecord(value) && typeof value.repo === 'string' ? (value as unknown as MirrorMeta) : null
}

export function changeOf(value: unknown): MirrorChange | null {
  return isRecord(value) && typeof value.repo === 'string' && typeof value.kind === 'string' ? (value as unknown as MirrorChange) : null
}

export interface StateStoreMirrorOptions {
  store: MirrorStateStore
  /** The log keeps about this many newest changes. */
  maxLen?: number
  /** The first key segment, `gh` by default; a consumer that keeps a second mirror in the same store passes its own. */
  prefix?: string
  /** Called with a line for each stored record the adapter skips because it is not a mirror record (another writer's format, a damaged value). */
  warn?: (message: string) => void
}

/** A `MirrorStore` that writes issues and PRs as per-number fields of `<prefix>:<repo>:issues` / `:prs`, meta under a key, and one entry per change to `<prefix>:changes`. */
export function createStateStoreMirrorStore({ store, maxLen = 1000, prefix = 'gh', warn }: StateStoreMirrorOptions): MirrorStore {
  const changesKey = `${prefix}:changes`
  const reposKey = `${prefix}:repos`
  const issuesKey = (repo: string): string => `${prefix}:${repo.toLowerCase()}:issues`
  const prsKey = (repo: string): string => `${prefix}:${repo.toLowerCase()}:prs`
  const metaKey = (repo: string): string => `${prefix}:${repo.toLowerCase()}:mirror-meta`
  /** Repos this instance has registered in the repos key; a fresh process checks once. */
  const registered = new Set<string>()

  const register = async (repo: string): Promise<void> => {
    const lower = repo.toLowerCase()
    if (registered.has(lower)) return
    const stored = (await store.getRecords(reposKey, [lower]))[lower]
    if (stored !== repo) await store.putRecords(reposKey, { [lower]: repo })
    registered.add(lower)
  }

  const skipped = (set: string, field: string): void => warn?.(`[mirror] ${set} field ${field} skipped: not a mirror record`)

  const loadFields = async <T>(set: string, parse: (value: unknown) => T | null): Promise<T[]> => {
    const all = await store.getAllRecords(set)
    return Object.entries(all).flatMap(([field, value]) => {
      const parsed = parse(value)
      if (parsed === null) skipped(set, field)
      return parsed === null ? [] : [parsed]
    })
  }

  const loadField = async <T>(set: string, number: number, parse: (value: unknown) => T | null): Promise<T | null> => {
    const value = (await store.getRecords(set, [String(number)]))[String(number)]
    const parsed = parse(value)
    if (parsed === null && value !== undefined) skipped(set, String(number))
    return parsed
  }

  /**
   * docketship#4935: per PR set, each held PR's head SHA by number, so a lookup by SHA parses one record. A whole read fills it and this instance's saves keep it.
   * Another writer's save leaves it behind: a hit is checked against its record, and a miss reads as a PR the mirror does not hold, which the caller answers by reading GitHub.
   */
  const heads = new Map<string, Map<number, string>>()
  /** Per PR set, the saves this instance has finished, so a whole read that a save overtook fills no index. */
  const prSaves = new Map<string, number>()

  const loadPrs = async (repo: string): Promise<MirrorPr[]> => {
    const set = prsKey(repo)
    const saves = prSaves.get(set) ?? 0
    const prs = await loadFields(set, prOf)
    if ((prSaves.get(set) ?? 0) === saves) heads.set(set, new Map(prs.map((pr) => [pr.number, pr.headSha])))
    return prs
  }

  /**
   * docketship#5291: per issue set, each held issue's `updatedAt` by number, so the newest one reads without parsing every record. A whole read fills it and this instance's saves keep it.
   * Another writer's save leaves it behind: the newest entry is checked against its record, and a mismatch, or an index with no usable entry, reads the set whole.
   */
  const updates = new Map<string, Map<number, string>>()
  /** Per issue set, the saves this instance has finished, so a whole read that a save overtook fills no index. */
  const issueSaves = new Map<string, number>()

  const loadIssues = async (repo: string): Promise<MirrorIssue[]> => {
    const set = issuesKey(repo)
    const saves = issueSaves.get(set) ?? 0
    const issues = await loadFields(set, issueOf)
    if ((issueSaves.get(set) ?? 0) === saves) updates.set(set, new Map(issues.map((issue) => [issue.number, issue.updatedAt])))
    return issues
  }

  const newestUpdate = async (repo: string, except: ReadonlySet<number>): Promise<string | undefined> => {
    const set = issuesKey(repo)
    const index = updates.get(set)
    if (index !== undefined) {
      let best: { number: number; updatedAt: string } | undefined
      for (const [number, updatedAt] of index) if (!except.has(number) && !Number.isNaN(Date.parse(updatedAt)) && (best === undefined || Date.parse(updatedAt) > Date.parse(best.updatedAt))) best = { number, updatedAt }
      if (best !== undefined && (await loadField(set, best.number, issueOf))?.updatedAt === best.updatedAt) return best.updatedAt
    }
    return newestIssueUpdate(await loadIssues(repo), except)
  }

  const saveFields = async (repo: string, set: string, values: readonly unknown[], changed: readonly number[], removed: readonly number[]): Promise<void> => {
    await register(repo)
    if (changed.length > 0) {
      const byNumber = new Map<number, unknown>()
      for (const candidate of values) if (isRecord(candidate) && typeof candidate.number === 'number' && !byNumber.has(candidate.number)) byNumber.set(candidate.number, candidate)
      const records: Record<string, unknown> = {}
      for (const number of changed) {
        const value = byNumber.get(number)
        if (value !== undefined) records[String(number)] = value
      }
      if (Object.keys(records).length > 0) await store.putRecords(set, records)
    }
    if (removed.length > 0) await store.deleteRecords(set, removed.map(String))
  }

  return {
    loadIssues,
    loadIssue: (repo, number) => loadField(issuesKey(repo), number, issueOf),
    newestIssueUpdate: newestUpdate,
    async saveIssues(repo, issues, changed, removed) {
      const set = issuesKey(repo)
      await saveFields(repo, set, issues, changed, removed)
      issueSaves.set(set, (issueSaves.get(set) ?? 0) + 1)
      const index = updates.get(set)
      if (index === undefined) return
      const written = new Set(changed)
      // `saveFields` writes the first record of each number, so the index takes the same one.
      for (const issue of issues) if (written.delete(issue.number)) index.set(issue.number, issue.updatedAt)
      for (const number of removed) index.delete(number)
    },
    loadPrs,
    loadPr: (repo, number) => loadField(prsKey(repo), number, prOf),
    async loadPrByHead(repo, headSha) {
      const set = prsKey(repo)
      const index = heads.get(set)
      if (index !== undefined) {
        const numbers = [...index].flatMap(([number, sha]) => (sha === headSha ? [number] : []))
        if (numbers.length === 0) return null
        const pr = await loadField(set, Math.min(...numbers), prOf)
        if (pr?.headSha === headSha) return pr
      }
      return (await loadPrs(repo)).find((pr) => pr.headSha === headSha) ?? null
    },
    async savePrs(repo, prs, changed, removed) {
      const set = prsKey(repo)
      await saveFields(repo, set, prs, changed, removed)
      prSaves.set(set, (prSaves.get(set) ?? 0) + 1)
      const index = heads.get(set)
      if (index === undefined) return
      const written = new Set(changed)
      // `saveFields` writes the first record of each number, so the index takes the same one.
      for (const pr of prs) if (written.delete(pr.number)) index.set(pr.number, pr.headSha)
      for (const number of removed) index.delete(number)
    },
    async loadMeta(repo) {
      return metaOf(await store.get(metaKey(repo)))
    },
    async saveMeta(repo, meta) {
      await store.set(metaKey(repo), meta)
    },
    async appendChange(change) {
      return store.append(changesKey, change, maxLen)
    },
    async readAfter(cursor, options) {
      const entries = await store.readAfter(changesKey, cursor ?? LOG_FROM_START, options?.waitMs === undefined ? undefined : { waitMs: options.waitMs })
      return entries.flatMap(({ cursor: next, entry }) => {
        const change = changeOf(entry)
        return change === null ? [] : [{ cursor: next, change }]
      })
    },
  }
}