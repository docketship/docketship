import { useMemo } from 'react'
import { filterByRepo, hubReposParam, includesRepo, selectedRepos, type RepoFilter } from './repo-filter.js'
import { filterOfSwitches, useRepoSwitches } from './repo-switches.js'

/** What a page reads of the repos that are on. */
export interface RepoFilterState {
  filter: RepoFilter
  /** True when `repo` is on. */
  includes: (repo: string) => boolean
  /** `items` narrowed to the repos that are on. */
  only: <T>(items: readonly T[], repoOf: (item: T) => string) => T[]
  /** The repos of `known` that are on. */
  selected: (known: readonly string[]) => string[]
  /** The `repos` query value for a hub read: `null` for every repo. */
  hubParam: (known: readonly string[]) => string | null
  /** A stable text for the filter, for an effect's dependencies. */
  key: string
}

/** The repos docketship works in (`repo-switches.ts`), as every page narrows its rows. */
export function useRepoFilter(): RepoFilterState {
  const { list } = useRepoSwitches()
  return useMemo(() => {
    const filter = filterOfSwitches(list)
    return {
      filter,
      includes: (repo) => includesRepo(filter, repo),
      only: (items, repoOf) => filterByRepo(filter, items, repoOf),
      selected: (known) => selectedRepos(filter, known),
      hubParam: (known) => hubReposParam(filter, known),
      key: filter.all ? '*' : [...filter.repos].sort().join(','),
    }
  }, [list])
}
