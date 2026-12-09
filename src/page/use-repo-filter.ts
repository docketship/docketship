import { useCallback, useMemo, useState } from 'react'
import { filterByRepo, hubReposParam, includesRepo, loadRepoFilter, saveRepoFilter, selectedRepos, withReposParam, type RepoFilter } from './repo-filter.js'

// The browser's localStorage, or a no-op store when it is missing or throws. Kept local so this hook does not pull page-state's import graph into every page.
const NOOP = { getItem: (): string | null => null, setItem: (): void => undefined }
function repoStorage(): { getItem(key: string): string | null; setItem(key: string, value: string): void } {
  try {
    return typeof localStorage === 'undefined' ? NOOP : localStorage
  } catch {
    return NOOP
  }
}

/** What a page reads from the owner's repo choice. */
export interface RepoFilterState {
  filter: RepoFilter
  setFilter: (next: RepoFilter) => void
  /** True when `repo` is in view. */
  includes: (repo: string) => boolean
  /** `items` narrowed to the repos in view. */
  only: <T>(items: readonly T[], repoOf: (item: T) => string) => T[]
  /** The repos of `known` in view. */
  selected: (known: readonly string[]) => string[]
  /** The `repos` query value for a hub read: `null` for every repo. */
  hubParam: (known: readonly string[]) => string | null
  /** A stable text for the filter, for an effect's dependencies. */
  key: string
}

const filterKey = (filter: RepoFilter): string => (filter.all ? '*' : [...filter.repos].sort().join(','))

/**
 * The owner's repo choice (2026-11-13): loaded from the URL's `?repos=` (which wins) or from `localStorage`, written back to both on every change.
 * A storage or history that throws leaves the page working with the choice in memory.
 */
export function useRepoFilter(): RepoFilterState {
  const [filter, setHeld] = useState<RepoFilter>(() => loadRepoFilter(repoStorage(), typeof location === 'undefined' ? '' : location.search))
  const setFilter = useCallback((next: RepoFilter): void => {
    setHeld(next)
    saveRepoFilter(repoStorage(), next)
    try {
      history.replaceState(history.state, '', `${location.pathname}${withReposParam(location.search, next)}${location.hash}`)
    } catch {
      // no history: the choice stays in storage and memory
    }
  }, [])
  const key = filterKey(filter)
  return useMemo(
    () => ({
      filter,
      setFilter,
      includes: (repo) => includesRepo(filter, repo),
      only: (items, repoOf) => filterByRepo(filter, items, repoOf),
      selected: (known) => selectedRepos(filter, known),
      hubParam: (known) => hubReposParam(filter, known),
      key,
    }),
    // `key` changes exactly when `filter`'s content does.
    [key, setFilter],
  )
}
