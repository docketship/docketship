// The repos the picker's views include: the ones that are on (`repo-switches.ts`). Pure. No zod or node imports (the page bundles this module).

/** `all` tracks every repo, including one that appears later. An explicit set holds lower-cased `owner/name` entries; an empty set shows nothing. */
export type RepoFilter = { all: true } | { all: false; repos: ReadonlySet<string> }

const norm = (repo: string): string => repo.trim().toLowerCase()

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
