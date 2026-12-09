// The owner's choice of which repos the picker's views include (2026-11-13). Pure: storage and the URL's query string come in as arguments. No zod or node imports (the page bundles this module).

/** `all` tracks every repo, including one that appears later. An explicit set holds lower-cased `owner/name` entries; an empty set shows nothing. */
export type RepoFilter = { all: true } | { all: false; repos: ReadonlySet<string> }

export const ALL_REPOS: RepoFilter = { all: true }
const REPO_STORAGE_KEY = 'picker.repos'
const norm = (repo: string): string => repo.trim().toLowerCase()

interface KeyValueStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** The filter a query string names: `?repos=a/b,c/d`. `null` when the string has no `repos` key; `?repos=` alone names the empty set. */
export function parseReposParam(search: string): RepoFilter | null {
  const raw = new URLSearchParams(search).get('repos')
  if (raw === null) return null
  const repos = raw.split(',').map(norm).filter((r) => r !== '')
  return { all: false, repos: new Set(repos) }
}

/** The stored filter; a missing, unreadable or malformed value reads as every repo. */
function loadStoredRepoFilter(storage: KeyValueStorage): RepoFilter {
  try {
    const raw = storage.getItem(REPO_STORAGE_KEY)
    if (raw === null) return ALL_REPOS
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return ALL_REPOS
    const obj = parsed as { all?: unknown; repos?: unknown }
    if (obj.all === false && Array.isArray(obj.repos)) return { all: false, repos: new Set(obj.repos.filter((r): r is string => typeof r === 'string').map(norm)) }
    return ALL_REPOS
  } catch {
    return ALL_REPOS
  }
}

/** The filter in force on load: the URL's when it names one (a shared link wins), else the viewer's stored choice. */
export function loadRepoFilter(storage: KeyValueStorage, search: string): RepoFilter {
  return parseReposParam(search) ?? loadStoredRepoFilter(storage)
}

/** Stores the filter; a storage that throws leaves the page working without persistence. */
export function saveRepoFilter(storage: KeyValueStorage, filter: RepoFilter): void {
  try {
    storage.setItem(REPO_STORAGE_KEY, JSON.stringify(filter.all ? { all: true } : { all: false, repos: [...filter.repos] }))
  } catch {
    // no storage: the filter lives in the URL and this page's memory only
  }
}

/** `search` with the `repos` key set for an explicit filter and removed for `all`; every other key stays. Returns the string with its leading `?`, or `''`. */
export function withReposParam(search: string, filter: RepoFilter): string {
  const params = new URLSearchParams(search)
  if (filter.all) params.delete('repos')
  else params.set('repos', [...filter.repos].join(','))
  const text = params.toString().replace(/%2F/gi, '/').replace(/%2C/gi, ',')
  return text === '' ? '' : `?${text}`
}

/** True when `repo` is in view. */
export function includesRepo(filter: RepoFilter, repo: string): boolean {
  return filter.all || filter.repos.has(norm(repo))
}

/** The items of `items` whose repo is in view. */
export function filterByRepo<T>(filter: RepoFilter, items: readonly T[], repoOf: (item: T) => string): T[] {
  return filter.all ? [...items] : items.filter((item) => includesRepo(filter, repoOf(item)))
}

/** The repo a hub row key names (`story:owner/repo#7`, `env:owner/repo@main`), or '' for a key with none. */
export function repoOfKey(key: string): string {
  return /^[a-z]+:([^#@]+)[#@]/.exec(key)?.[1] ?? ''
}

/** The repos of `known` that the filter keeps. */
export function selectedRepos(filter: RepoFilter, known: readonly string[]): string[] {
  return known.filter((repo) => includesRepo(filter, repo))
}

/** Toggling a repo off `all` starts from the full known set. A set that ends equal to `known` collapses to `all`. */
export function toggleRepo(filter: RepoFilter, repo: string, known: readonly string[]): RepoFilter {
  const current = new Set(selectedRepos(filter, known).map(norm))
  const key = norm(repo)
  if (current.has(key)) current.delete(key)
  else current.add(key)
  return known.length > 0 && known.every((r) => current.has(norm(r))) ? ALL_REPOS : { all: false, repos: current }
}

export const selectNoRepos = (): RepoFilter => ({ all: false, repos: new Set() })

/** The selector button's text: `All repos`, or `2 of 5 repos`. */
export function repoFilterLabel(filter: RepoFilter, known: readonly string[]): string {
  const n = selectedRepos(filter, known).length
  return known.length > 0 && n === known.length ? 'All repos' : `${n} of ${known.length} repos`
}

/** The comma list the hub's `repos` query takes, or `null` for every repo. An empty string means no repo. */
export function hubReposParam(filter: RepoFilter, known: readonly string[]): string | null {
  if (filter.all) return null
  if (known.length > 0 && known.every((repo) => filter.repos.has(norm(repo)))) return null
  return [...filter.repos].join(',')
}

/** The distinct repos among `names` (case-insensitive, first spelling kept, empty names dropped), sorted. */
export function knownRepoNames(names: readonly string[]): string[] {
  const seen = new Map<string, string>()
  for (const name of names) if (name.trim() !== '' && !seen.has(norm(name))) seen.set(norm(name), name.trim())
  return [...seen.values()].sort((a, b) => a.localeCompare(b))
}
